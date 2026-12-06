import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceId, WorkspaceRecord } from "@praxis/contracts";
import { z } from "zod";

const areas = ["worktrees", "artifacts", "cache"] as const;
const bytes = z.int().nonnegative();
const entryName = z.string().min(1).max(255).regex(/^[^\\/:\p{Cc}]+$/u).refine((name) => name !== "." && name !== "..");
const anchor = z.string().regex(/^[a-f0-9]{64}$/);
const targetSchema = z.strictObject({
  area: z.enum(areas),
  name: entryName,
  protection: z.enum(["protected", "unknown"]),
});
export type WorkspaceStorageTarget = z.infer<typeof targetSchema>;

export const workspaceStoragePolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  warningWorkspaceBytes: bytes.optional(),
  minimumVolumeFreeBytes: bytes.optional(),
  minimumSettledDays: z.int().min(0).max(365).default(0),
});
type Policy = z.infer<typeof workspaceStoragePolicySchema>;

const totals = z.strictObject({ protectedBytes: bytes, unknownBytes: bytes });
const measurementIssue = z.enum(["changed", "unavailable", "limit"]);
const measurement = z.strictObject({
  bytes, issue: measurementIssue.nullable(),
  frames: z.array(z.strictObject({ name: entryName.nullable(), stamp: anchor, after: entryName.nullable() }))
    .min(1).max(65).refine(([root, ...children]) => root?.name === null && children.every(({ name }) => name !== null)),
});
type Measurement = z.infer<typeof measurement>;
type MeasurementResult = { pending: Measurement } | { bytes: number; issue: z.infer<typeof measurementIssue> | null };
const scanSchema = z.strictObject({
  id: z.uuid(), binding: anchor, startedAt: z.iso.datetime(), observedAt: z.iso.datetime(),
  cursor: z.int().nonnegative(), targets: z.array(targetSchema).max(256), incompleteTargets: z.int().nonnegative(),
  measurement: measurement.extend({ revision: z.int().positive() }).optional(),
  measurementIssues: z.strictObject({ changed: bytes, unavailable: bytes, limit: bytes }).optional(),
  availableBytes: bytes.nullable(), policy: workspaceStoragePolicySchema,
  areas: z.strictObject({ worktrees: totals, artifacts: totals, cache: totals }),
});
type Scan = z.infer<typeof scanSchema>;

export function initializeWorkspaceStorage(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_storage_scan (
      workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspace_registry(id),
      current_scan TEXT NOT NULL,
      latest_scan TEXT
    ) STRICT
  `);
}

function binding(root: string) {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || realpathSync(root) !== root) {
    throw new Error("The registered workspace folder could not be verified.");
  }
  return createHash("sha256").update([stat.dev, stat.ino, stat.birthtimeNs].join("/")).digest("hex");
}

function project(scan: Scan) {
  const buckets = Object.values(scan.areas);
  const protectedBytes = buckets.reduce((total, area) => total + area.protectedBytes, 0);
  const unknownBytes = buckets.reduce((total, area) => total + area.unknownBytes, 0);
  const { warningWorkspaceBytes, minimumVolumeFreeBytes, minimumSettledDays } = scan.policy;
  const complete = scan.cursor === scan.targets.length;
  return {
    scanId: scan.id, startedAt: scan.startedAt, observedAt: scan.observedAt,
    status: !complete ? "scanning" : scan.incompleteTargets ? "partial" : "complete",
    measuredTargets: scan.cursor, totalTargets: scan.targets.length, incompleteTargets: scan.incompleteTargets,
    inProgressBytes: scan.measurement?.bytes ?? 0,
    measurementIssues: scan.measurementIssues ?? { changed: 0, unavailable: 0, limit: 0 },
    protectedBytes, unknownBytes, verifiedReclaimableBytes: 0, reclaimability: "requires-owner-review", areas: scan.areas,
    volumeAvailableBytes: scan.availableBytes, minimumSettledDays,
    workspaceWarning: warningWorkspaceBytes === undefined ? null : protectedBytes + unknownBytes >= warningWorkspaceBytes,
    freeSpaceWarning: minimumVolumeFreeBytes === undefined || scan.availableBytes === null
      ? null : scan.availableBytes < minimumVolumeFreeBytes,
  };
}

export class WorkspaceStorage {
  constructor(
    private readonly database: DatabaseSync,
    private readonly transaction: <T>(write: () => T) => T,
    private readonly requireSelected: (id: WorkspaceId) => WorkspaceRecord,
  ) {}

  policy(value: unknown) {
    return workspaceStoragePolicySchema.parse(value);
  }

  scope(id: WorkspaceId) {
    const { root } = this.requireSelected(id);
    return { root, binding: binding(root) };
  }

  inspect(id: WorkspaceId) {
    const scope = this.scope(id);
    const scans = this.load(id);
    const current = scans?.current.binding === scope.binding ? scans.current : undefined;
    const latest = scans?.latest?.binding === scope.binding ? scans.latest : undefined;
    return {
      workspaceId: id,
      current: current ? project(current) : null,
      latest: latest ? project(latest) : null,
    };
  }

  next(id: WorkspaceId, expected: string) {
    this.verify(id, expected);
    const scan = this.load(id)?.current;
    return scan?.binding === expected
      ? { id: scan.id, cursor: scan.cursor, target: scan.targets[scan.cursor], measurement: scan.measurement }
      : undefined;
  }

  begin(id: WorkspaceId, expected: string, targets: WorkspaceStorageTarget[], incompleteTargets: number,
    policy: Policy, availableBytes: number | null, refresh: boolean, previousScanId?: string | null) {
    return this.transaction(() => {
      this.verify(id, expected);
      const current = this.load(id)?.current;
      if (previousScanId !== undefined && (current?.id ?? null) !== previousScanId) return false;
      if (current?.binding === expected && (current.cursor < current.targets.length || !refresh)) return false;
      const now = new Date().toISOString();
      const empty = () => ({ protectedBytes: 0, unknownBytes: 0 });
      const scan = scanSchema.parse({
        id: randomUUID(), binding: expected, startedAt: now, observedAt: now, cursor: 0,
        targets, incompleteTargets, availableBytes, policy,
        areas: { worktrees: empty(), artifacts: empty(), cache: empty() },
      });
      this.save(id, scan);
      return true;
    });
  }

  record(id: WorkspaceId, expected: string, scanId: string, cursor: number, revision: number, result: MeasurementResult,
    availableBytes: number | null) {
    return this.transaction(() => {
      this.verify(id, expected);
      const scan = this.load(id)?.current;
      if (!scan || scan.id !== scanId || scan.cursor !== cursor || scan.binding !== expected ||
          (scan.measurement?.revision ?? 0) !== revision) return false;
      const target = scan.targets[cursor];
      if (!target) return false;
      if ("pending" in result) {
        scan.measurement = { ...measurement.parse(result.pending), revision: revision + 1 };
      } else {
        const area = scan.areas[target.area];
        const category = result.issue === null && target.protection === "protected" ? "protectedBytes" : "unknownBytes";
        area[category] += bytes.parse(result.bytes);
        delete scan.measurement;
        scan.cursor++;
        if (result.issue !== null) {
          scan.incompleteTargets++;
          scan.measurementIssues ??= { changed: 0, unavailable: 0, limit: 0 };
          scan.measurementIssues[result.issue]++;
        }
      }
      scan.observedAt = new Date().toISOString();
      scan.availableBytes = availableBytes;
      this.save(id, scan);
      return true;
    });
  }

  private verify(id: WorkspaceId, expected: string) {
    if (this.scope(id).binding !== expected) throw new Error("The workspace folder changed during storage accounting.");
  }

  private load(id: WorkspaceId) {
    const result = this.database.prepare("SELECT current_scan, latest_scan FROM workspace_storage_scan WHERE workspace_id = ?")
      .get(id) as { current_scan: string; latest_scan: string | null } | undefined;
    if (!result) return;
    return {
      current: scanSchema.parse(JSON.parse(result.current_scan)),
      latest: result.latest_scan === null ? undefined : scanSchema.parse(JSON.parse(result.latest_scan)),
    };
  }

  private save(id: WorkspaceId, value: Scan) {
    const scan = scanSchema.parse(value);
    const data = JSON.stringify(scan);
    this.database.prepare(`
      INSERT INTO workspace_storage_scan (workspace_id, current_scan, latest_scan) VALUES (?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET current_scan = excluded.current_scan,
        latest_scan = COALESCE(excluded.latest_scan, workspace_storage_scan.latest_scan)
    `).run(id, data, scan.cursor === scan.targets.length && scan.incompleteTargets === 0 ? data : null);
  }
}
