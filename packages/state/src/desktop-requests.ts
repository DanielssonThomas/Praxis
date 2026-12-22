import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { McpClients } from "./mcp-clients.js";
import { workspaceIdSchema } from "@praxis/contracts";

const accessOutcomes = {
  unlock_manager: ["unlocked", "already_open"],
  lock_manager: ["locked", "already_locked"],
  unlock_overview: ["unlocked", "already_open"],
  lock_overview: ["locked", "already_locked"],
  unlock_activity: ["unlocked", "already_open"],
  lock_activity: ["locked", "already_locked"],
  kanban_unlock: ["unlocked", "already_open"],
  kanban_lock: ["locked", "already_locked"],
  unlock_reports: ["unlocked", "already_open"],
  lock_reports: ["locked", "already_locked"],
  unlock_workspace_registry: ["unlocked", "already_open"],
  unlock_provider_investigation: ["unlocked", "already_open"],
  unlock_jira_investigation: ["unlocked", "already_open"],
  kanban_open_issue: ["opened"],
  pick_workspace_root: ["selected"],
  exchange_desktop_presentation: ["checked"],
  observe_read: ["recorded"],
};
const outcomes: Record<string, string[]> = {
  ...accessOutcomes,
  host_diagnostics: ["none", "startup_problem", "runtime_problem"],
  export_system_health: ["saved"],
  export_report: ["download_requested"],
  check_desktop_update: ["current", "available", "unsupported", "unavailable"],
  update_desktop: ["current", "unsupported", "unavailable", "installer_started", "verification_failed"],
  retry_host: ["ready"],
  setup_environment: ["windows", "macos", "linux"],
  inspect_setup: ["ready", "needs_setup"],
  pick_hermes_worker_destination: ["selected"],
  hermes_recovery: ["ready", "available", "unavailable"],
  apply_setup: ["applied", "needs_setup"],
  setup_model_catalog: ["live", "cached"],
  test_setup_connection: ["connected", "needs_credential", "needs_sign_in", "unavailable"],
  setup_codex_sign_in: ["signed_in", "needs_sign_in"],
  open_setup_provider_page: ["opened"],
};
const build = z.string().regex(/^[0-9a-f]{64}$/);
const previewVersion = z.string().max(64).regex(/^0\.1\.1-preview\.(?:0|[1-9]\d*)\.[1-9]\d*$/);
const inspection = z.strictObject({
  installedVersion: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-preview\.\d+\.\d+)?$/),
  executableSha256: build, state: z.enum(["unsupported", "unavailable", "available", "current"]),
  target: z.strictObject({ version: previewVersion, revision: z.string().regex(/^[0-9a-f]{40}$/), installerSha256: build }).nullable(),
}).refine(value => (value.state === "available") === (value.target !== null));
const needsInspection = (action: string) => action === "update_desktop" || action === "check_desktop_update";
function validOutcome(action: string, update: z.infer<typeof inspection> | undefined, outcome: string) {
  if (["failed", "cancelled", "interrupted"].includes(outcome)) return true;
  if (!needsInspection(action)) return outcomes[action].includes(outcome);
  if (!update) return false;
  if (action === "update_desktop" && update.target) return ["installer_started", "verification_failed"].includes(outcome);
  return outcome === update.state;
}
const common = {
  submissionId: z.uuid(), workspaceId: workspaceIdSchema.nullable(),
  action: z.string().refine(value => Object.hasOwn(outcomes, value)),
};
const external = z.strictObject({ ...common, kind: z.enum(["request", "status", "cancel"]) });
const native = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list") }),
  z.strictObject({ ...common, kind: z.literal("decline") }),
  z.strictObject({ ...common, kind: z.literal("begin"), claimId: z.uuid(), update: inspection.optional() }),
  z.strictObject({ ...common, kind: z.literal("finish"), claimId: z.uuid(), outcome: z.string() }),
]);

const guidance = {
  pending: "Review this request in the selected Praxis desktop. Private choices and sign-in stay there.",
  running: "Follow the same request. The desktop owner controls the action.",
  completed: "Review the native outcome. Check the current state before further action.",
  declined: "The desktop owner declined this request.",
  cancelled: "The request was cancelled. No further action is scheduled.",
  expired: "Review current state before requesting a fresh action.",
  interrupted: "The desktop result is unconfirmed. Verify the local result before requesting anything again.",
  failed: "Review the failure in the desktop before requesting another attempt.",
};
const stored = z.strictObject({
  grantVersion: z.int().positive().optional(),
  ...common, actor: z.union([z.literal("operator"), z.uuid()]), createdAt: z.int().nonnegative(),
  expiresAt: z.int().nonnegative(), status: z.enum(Object.keys(guidance) as (keyof typeof guidance)[]),
  claimId: z.uuid().optional(), outcome: z.string().optional(), update: inspection.optional(),
}).refine(row => {
  if ((row.actor !== "operator") !== (row.grantVersion !== undefined)) return false;
  if (row.createdAt > row.expiresAt || !!row.update !== (!!row.claimId && needsInspection(row.action))) return false;
  if (!row.claimId) return row.outcome === undefined && ["pending", "declined", "cancelled", "expired"].includes(row.status);
  if (row.outcome === undefined) return row.status === "running" || row.status === "interrupted";
  if (!validOutcome(row.action, row.update, row.outcome)) return false;
  if (needsInspection(row.action) && (row.outcome === "verification_failed" || row.outcome === "unavailable")) return row.status === "failed";
  if (row.status === "completed") return outcomes[row.action].includes(row.outcome);
  return ["failed", "cancelled", "interrupted"].includes(row.status) && row.outcome === row.status;
});
type Row = z.infer<typeof stored>;
type Update = { kind: "ok"; value: object } | { kind: "invalid" | "conflict" | "full" | "denied" | "quota" };
function publicReceipt({ workspaceId, action, actor, submissionId, status, outcome, createdAt, expiresAt, update }: Row) {
  let nextAction = guidance[status];
  if (action === "update_desktop") {
    if (status === "pending") nextAction = "Review the exact build and confirm installation in the desktop. This may restart Praxis.";
    if (status === "interrupted" || status === "running" || outcome === "installer_started")
      nextAction = "After reopening, reconnect and request check_desktop_update with a fresh ID. Compare the installed version and executable hash. Host closure cannot prove installation.";
    if (outcome === "verification_failed") nextAction = "Update verification failed. Review the trusted preview in the desktop before any new request.";
  }
  if (action === "export_report" && outcome === "download_requested")
    nextAction = "The desktop requested a download. Check locally whether the report was saved.";
  return { workspaceId, actor, submissionId, action, status, createdAt, expiresAt,
    ...(outcome && { outcome }), ...(update && { update }), nextAction };
}

export class DesktopRequests {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(fn: () => T) => T,
    private readonly clients: McpClients) {
    db.exec(`CREATE TABLE IF NOT EXISTS desktop_request (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, updated INTEGER NOT NULL, payload TEXT NOT NULL
    ) STRICT`);
  }

  private permitted(workspace: Row["workspaceId"], actor: string, version: number | undefined, action: string) {
    if (actor === "operator") return version === undefined;
    if (!workspace || !version) return false;
    const clients = this.clients;
    return clients.permitted(workspace, actor, version, "read") &&
      clients.permitted(workspace, actor, version, "execute") &&
      (Object.hasOwn(accessOutcomes, action) || clients.permitted(workspace, actor, version, "admin"));
  }

  exchange(input: unknown, workspaceId: Row["workspaceId"], actor: string, fromDesktop: boolean,
    grantVersion?: number): Update {
    if (fromDesktop && actor !== "operator") return { kind: "denied" };
    const parsed = (fromDesktop ? native : external).safeParse(input);
    if (!parsed.success) return { kind: "invalid" };
    const data = parsed.data;
    if (data.kind === "begin" && !!data.update !== needsInspection(data.action)) return { kind: "invalid" };
    if (data.kind === "finish" && !["cancelled", "failed", "interrupted", ...outcomes[data.action]].includes(data.outcome))
      return { kind: "invalid" };
    return this.transaction<Update>(() => {
      const now = Date.now();
      const scope = workspaceId ?? "";
      const save = (row: Row) => this.db.prepare(`INSERT INTO desktop_request VALUES(?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, payload=excluded.payload`)
        .run(row.submissionId, scope, now, JSON.stringify(stored.parse(row)));
      const read = (id: unknown, payload: unknown): Row => {
        const row = stored.parse(JSON.parse(String(payload)));
        if (row.submissionId !== id || row.workspaceId !== workspaceId) throw new Error("Invalid desktop request scope.");
        if ((row.status === "pending" || row.status === "running") &&
            !this.permitted(workspaceId, row.actor, row.grantVersion, row.action)) {
          row.status = row.status === "pending" ? "cancelled" : "interrupted";
          save(row);
        }
        if (row.expiresAt <= now && (row.status === "pending" || row.status === "running")) {
          row.status = row.status === "pending" ? "expired" : "interrupted";
          save(row);
        }
        return row;
      };
      const pending = () => this.db.prepare(`SELECT id, payload FROM desktop_request WHERE workspace=?
        AND json_extract(payload,'$.status') IN ('pending','running') ORDER BY updated,id LIMIT 26`).all(scope)
        .map(row => read(row.id, row.payload)).filter(row => row.status === "pending" || row.status === "running");
      if (data.kind === "list") {
        // Only the native review list can identify the client behind a request.
        const items = pending().map(row => {
          const requester = row.actor !== "operator" && row.workspaceId && row.grantVersion
            ? this.clients.desktopRequester(row.workspaceId, row.actor, row.grantVersion) : undefined;
          return { ...publicReceipt(row), ...(requester && { requester }) };
        });
        return { kind: "ok", value: { items } };
      }
      if (data.workspaceId !== workspaceId) return { kind: "conflict" };
      if (!fromDesktop && !this.permitted(workspaceId, actor, grantVersion, data.action)) return { kind: "denied" };
      if (!workspaceId && Object.hasOwn(accessOutcomes, data.action) && data.action !== "pick_workspace_root")
        return { kind: "conflict" };
      const previous = this.db.prepare("SELECT payload,workspace FROM desktop_request WHERE id=?").get(data.submissionId);
      if (previous && previous.workspace !== scope) return { kind: "conflict" };
      let row = previous && read(data.submissionId, previous.payload);
      if (!row) {
        if (data.kind !== "request") return { kind: "conflict" };
        if (pending().length >= 24) return { kind: "full" };
        if (actor !== "operator" && (!workspaceId || !grantVersion ||
          !this.clients.consumeDesktopRequest(workspaceId, actor, grantVersion))) return { kind: "quota" };
        row = { submissionId: data.submissionId, workspaceId, actor, action: data.action, grantVersion,
          createdAt: now, expiresAt: now + 15 * 60_000, status: "pending" };
        save(row);
      }
      if (data.action !== row.action || workspaceId !== row.workspaceId || (!fromDesktop && (row.actor !== actor || row.grantVersion !== grantVersion)))
        return { kind: "conflict" };
      if (data.kind === "begin") {
        if (row.status !== "pending") return { kind: "conflict" };
        row.status = "running";
        row.claimId = data.claimId;
        if (data.update) row.update = data.update;
        row.expiresAt = now + 30 * 60_000;
        save(row);
      }
      if (data.kind === "cancel" || data.kind === "decline") {
        if (row.status !== "pending") return { kind: "conflict" };
        row.status = data.kind === "cancel" ? "cancelled" : "declined";
        save(row);
      }
      if (data.kind === "finish") {
        if (row.claimId !== data.claimId) return { kind: "conflict" };
        // Acknowledge the expired claim without altering its unconfirmed terminal state.
        if (row.status === "interrupted" && row.outcome === undefined)
          return { kind: "ok", value: publicReceipt(row) };
        if (!validOutcome(row.action, row.update, data.outcome)) return { kind: "invalid" };
        if (row.status !== "running" && row.outcome !== data.outcome) return { kind: "conflict" };
        if (row.status === "running") {
          row.outcome = data.outcome;
          row.status = row.update && ["verification_failed", "unavailable"].includes(data.outcome) ? "failed" :
            data.outcome === "failed" || data.outcome === "cancelled" || data.outcome === "interrupted"
            ? data.outcome : "completed";
          save(row);
        }
      }
      return { kind: "ok", value: publicReceipt(row) };
    });
  }
}
