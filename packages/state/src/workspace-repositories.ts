import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceId } from "@praxis/contracts";

export type RepositoryChoice = {
  path: string;
  label: string;
  alias: string;
  repositoryAnchor: string | null;
  checkoutAnchor: string | null;
  checkoutRootAnchor: string;
  remoteKey: string | null;
};

export function initializeWorkspaceRepositories(database: DatabaseSync): void {
  database.exec(
    "CREATE TABLE IF NOT EXISTS workspace_discovery_completed (singleton INTEGER PRIMARY KEY CHECK (singleton = 1)) STRICT;"
    + "CREATE TABLE IF NOT EXISTS workspace_repository ("
    + "workspace_id TEXT NOT NULL REFERENCES workspace_registry(id), id TEXT NOT NULL,"
    + "name TEXT NOT NULL, alias TEXT NOT NULL, alias_key TEXT NOT NULL, remote_key TEXT,"
    + "PRIMARY KEY (workspace_id, id), UNIQUE (workspace_id, alias_key)) STRICT;"
    + "CREATE TABLE IF NOT EXISTS workspace_checkout ("
    + "workspace_id TEXT NOT NULL, repository_id TEXT NOT NULL, id TEXT NOT NULL,"
    + "path TEXT NOT NULL, repository_anchor TEXT, checkout_anchor TEXT, checkout_root_anchor TEXT NOT NULL,"
    + "PRIMARY KEY (workspace_id, id), UNIQUE (workspace_id, path), UNIQUE (workspace_id, checkout_anchor),"
    + "FOREIGN KEY (workspace_id, repository_id) REFERENCES workspace_repository(workspace_id, id)) STRICT;"
    + "CREATE INDEX IF NOT EXISTS workspace_checkout_repository_anchor ON workspace_checkout (workspace_id, repository_anchor);"
    + "CREATE INDEX IF NOT EXISTS workspace_repository_remote_key ON workspace_repository (workspace_id, remote_key);",
  );
}

const aliasKey = (alias: string) => alias.normalize("NFC").toLowerCase();

type RepositoryRow = { id: string; name: string; alias: string; remote_key: string | null };
type CheckoutRow = { id: string; path: string; repository_id: string };
type CheckoutIdentity = CheckoutRow & { checkout_root_anchor: string };

export class WorkspaceRepositoryConflict extends Error {}

export class WorkspaceRepositories {
  constructor(private readonly database: DatabaseSync) {}

  finishEnrollment(): void {
    this.database.exec("INSERT OR IGNORE INTO workspace_discovery_completed VALUES (1)");
  }

  enrollmentPending(): boolean {
    return !this.database.prepare("SELECT singleton FROM workspace_discovery_completed").get();
  }

  snapshot(id: WorkspaceId) {
    const repositoryRows = this.database.prepare("SELECT id, name, alias FROM workspace_repository WHERE workspace_id = ? ORDER BY alias_key").all(id) as Pick<RepositoryRow, "id" | "name" | "alias">[];
    const checkoutRows = this.database.prepare("SELECT id, path, repository_id FROM workspace_checkout WHERE workspace_id = ? ORDER BY path").all(id) as CheckoutRow[];
    const byRepository = new Map<string, { id: string; path: string }[]>();
    for (const checkout of checkoutRows) {
      const paths = byRepository.get(checkout.repository_id) ?? [];
      paths.push({ id: checkout.id, path: checkout.path });
      byRepository.set(checkout.repository_id, paths);
    }
    return repositoryRows.map(({ id, name, alias }) => ({ id, name, alias, checkouts: byRepository.get(id) ?? [] }));
  }

  lookup(id: WorkspaceId, choice: Omit<RepositoryChoice, "alias">) {
    const checkout = choice.checkoutAnchor ? this.database.prepare(
      "SELECT id, path, repository_id, checkout_root_anchor FROM workspace_checkout WHERE workspace_id = ? AND checkout_anchor = ?",
    ).get(id, choice.checkoutAnchor) as CheckoutIdentity | undefined : undefined;
    const atPath = this.database.prepare(
      "SELECT id, path, repository_id FROM workspace_checkout WHERE workspace_id = ? AND path = ?",
    ).get(id, choice.path) as CheckoutRow | undefined;
    const anchored = choice.repositoryAnchor ? this.database.prepare(
      "SELECT DISTINCT repository_id FROM workspace_checkout WHERE workspace_id = ? AND repository_anchor = ?",
    ).all(id, choice.repositoryAnchor) as Pick<CheckoutRow, "repository_id">[] : [];
    const remote = choice.remoteKey ? this.database.prepare(
      "SELECT id FROM workspace_repository WHERE workspace_id = ? AND remote_key = ?",
    ).all(id, choice.remoteKey) as Pick<RepositoryRow, "id">[] : [];
    const match = checkout?.repository_id ?? (anchored.length === 1 ? anchored[0].repository_id : undefined)
      ?? (remote.length === 1 ? remote[0].id : undefined);
    const repository = match ? this.database.prepare(
      "SELECT id, name, alias, remote_key FROM workspace_repository WHERE workspace_id = ? AND id = ?",
    ).get(id, match) as RepositoryRow : undefined;
    return { checkout, atPath, repository };
  }

  register(id: WorkspaceId, entries: readonly RepositoryChoice[]): void {
    const checkoutAnchors = entries.flatMap(({ checkoutAnchor }) => checkoutAnchor === null ? [] : [checkoutAnchor]);
    if (new Set(checkoutAnchors).size !== checkoutAnchors.length) {
      throw new WorkspaceRepositoryConflict("Select one folder for each set of Git checkout metadata.");
    }
    const aliases = new Map<string, string>();
    for (const choice of entries) {
      const { checkout, atPath, repository } = this.lookup(id, choice);
      if (checkout && checkout.checkout_root_anchor !== choice.checkoutRootAnchor) {
        throw new WorkspaceRepositoryConflict("This Git metadata belongs to a different registered checkout folder.");
      }
      if (atPath && (!checkout || atPath.id !== checkout.id)) {
        throw new WorkspaceRepositoryConflict("A registered checkout at this folder has a different identity.");
      }
      const alias = choice.alias.normalize("NFC").trim();
      const key = aliasKey(alias);
      const owner = this.database.prepare("SELECT id FROM workspace_repository WHERE workspace_id = ? AND alias_key = ?")
        .get(id, key) as Pick<RepositoryRow, "id"> | undefined;
      if (owner && owner.id !== repository?.id) {
        throw new WorkspaceRepositoryConflict("Choose distinct aliases for different repositories.");
      }
      const repositoryId = repository?.id ?? "repository_" + randomUUID();
      if (aliases.has(repositoryId) && aliases.get(repositoryId) !== alias) {
        throw new WorkspaceRepositoryConflict("Use one alias for all checkouts of the same repository.");
      }
      aliases.set(repositoryId, alias);
      if (repository) {
        this.database.prepare("UPDATE workspace_repository SET alias = ?, alias_key = ? WHERE workspace_id = ? AND id = ?")
          .run(alias, key, id, repositoryId);
      } else {
        this.database.prepare("INSERT INTO workspace_repository (workspace_id, id, name, alias, alias_key, remote_key) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, repositoryId, choice.label, alias, key, choice.remoteKey);
      }
      if (checkout) {
        this.database.prepare("UPDATE workspace_checkout SET path = ? WHERE workspace_id = ? AND id = ?")
          .run(choice.path, id, checkout.id);
      } else {
        this.database.prepare(
          "INSERT INTO workspace_checkout (workspace_id, repository_id, id, path, repository_anchor, checkout_anchor, checkout_root_anchor) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(id, repositoryId, "checkout_" + randomUUID(), choice.path, choice.repositoryAnchor, choice.checkoutAnchor, choice.checkoutRootAnchor);
      }
    }
  }
}
