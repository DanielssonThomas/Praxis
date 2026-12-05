import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceId, WorkspaceRecord } from "@praxis/contracts";
import { z } from "zod";

export const systemHealthCheckIdSchema = z.enum([
  "manager", "workers", "provider", "board", "repositories", "worktrees", "approvals", "metering", "sync",
]);
const checkIds = systemHealthCheckIdSchema.options;
type CheckId = z.infer<typeof systemHealthCheckIdSchema>;
const timestamp = z.int().positive().max(0xffffffff);
const healthCheckSchema = z.strictObject({
  id: systemHealthCheckIdSchema,
  state: z.enum(["ready", "unavailable", "unconfigured", "disabled", "stale", "unverified"]),
  checkedAt: timestamp,
  observedAt: timestamp.optional(),
});
const snapshotSchema = z.array(healthCheckSchema).length(checkIds.length)
  .refine(checks => checks.every(({ id }, index) => id === checkIds[index]));

export type SystemHealthCheck = z.infer<typeof healthCheckSchema>;
type Scope = { workspaceId: WorkspaceId; binding: string };
type ObservationStatus = "never_observed" | "stale" | "unavailable" | "observed";
type Row = { binding: string; captured_ms: number; checks: string };
const freshnessSeconds = 300;

function missing(status: Exclude<ObservationStatus, "observed">, ids: CheckId[], capturedAt: number | null = null, ageSeconds: number | null = null) {
  return { observation: { status, capturedAt, ageSeconds }, checks: ids.map(id => ({
    id, state: "unknown" as const, checkedAt: null, observedAt: null, checkAgeSeconds: null, observationAgeSeconds: null,
  })) };
}

export class WorkspaceHealth {
  constructor(private readonly database: DatabaseSync, private readonly transaction: <T>(write: () => T) => T,
    private readonly requireSelected: (workspaceId: WorkspaceId) => WorkspaceRecord) {}

  scope(workspaceId: WorkspaceId): Scope {
    const { root } = this.requireSelected(workspaceId);
    const physical = lstatSync(root, { bigint: true });
    if (!physical.isDirectory() || !physical.ino || realpathSync(root) !== root) throw new Error("Workspace identity unavailable.");
    const binding = createHash("sha256").update([root, physical.dev, physical.ino, physical.birthtimeNs].join("/")).digest("hex");
    return { workspaceId, binding };
  }

  verify(scope: Scope): void {
    if (this.scope(scope.workspaceId).binding !== scope.binding) throw new Error("The health workspace changed.");
  }

  record(scope: Scope, capturedMs: number, checks: readonly SystemHealthCheck[], verifyOwner: () => void): void {
    const payload = JSON.stringify(snapshotSchema.parse(checks));
    this.transaction(() => {
      verifyOwner();
      this.verify(scope);
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS workspace_health_observation (
          workspace_id TEXT PRIMARY KEY REFERENCES workspace_registry(id),
          binding TEXT NOT NULL,
          captured_ms INTEGER NOT NULL,
          checks TEXT NOT NULL
        ) STRICT
      `);
      this.database.prepare(`
        INSERT INTO workspace_health_observation VALUES (?, ?, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET binding=excluded.binding, captured_ms=excluded.captured_ms, checks=excluded.checks
        WHERE excluded.captured_ms >= workspace_health_observation.captured_ms
      `).run(scope.workspaceId, scope.binding, capturedMs, payload);
    });
  }

  inspect(scope: Scope, allowed: readonly CheckId[]) {
    const ids = checkIds.filter(id => allowed.includes(id));
    let row: Row | undefined;
    try {
      if (this.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_health_observation' AND type='table'").get()) {
        row = this.database.prepare(`
          SELECT binding, captured_ms, substr(checks, 1, 4097) AS checks FROM workspace_health_observation WHERE workspace_id=?
        `).get(scope.workspaceId) as Row | undefined;
      }
    } catch { return missing("unavailable", ids); }
    if (!row) return missing("never_observed", ids);
    if (row.binding !== scope.binding) throw new Error("The recorded health workspace has changed.");

    try {
      const now = Math.floor(Date.now() / 1000);
      const capturedAt = timestamp.parse(Math.floor(row.captured_ms / 1000));
      const ageSeconds = now - capturedAt;
      if (ageSeconds < 0) return missing("unavailable", ids);
      if (ageSeconds > freshnessSeconds) return missing("stale", ids, capturedAt, ageSeconds);
      const checks = snapshotSchema.parse(JSON.parse(row.checks));
      if (checks.some(check => check.checkedAt > now || (check.observedAt ?? 0) > now)) return missing("unavailable", ids);
      return { observation: { status: "observed" as const, capturedAt, ageSeconds }, checks: checks.filter(check => ids.includes(check.id))
        .map(check => ({ ...check, observedAt: check.observedAt ?? null, checkAgeSeconds: now - check.checkedAt,
          observationAgeSeconds: check.observedAt === undefined ? null : now - check.observedAt })) };
    } catch { return missing("unavailable", ids); }
  }
}
