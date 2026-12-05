import type { DatabaseSync } from "node:sqlite";
import { eventIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { WorkspaceId } from "@praxis/contracts";
import { z } from "zod";

export const desktopTargetSchema = z.enum([
  "manager", "overview", "today", "kanban", "reports", "setup", "health", "settings", "activity", "activity_review", "worker_question",
]);
export const desktopPresentationSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  submissionId: z.uuid(),
  target: desktopTargetSchema,
  reviewId: eventIdSchema.optional(),
  questionId: eventIdSchema.optional(),
}).refine(({ target, reviewId, questionId }) => (target === "activity_review") === (reviewId !== undefined)
  && (target === "worker_question") === (questionId !== undefined));
export type DesktopPresentationRequest = z.infer<typeof desktopPresentationSchema>;
type Status = "pending" | "displayed" | "dismissed" | "replaced" | "expired" | "unavailable";
type Actor = { principalId: string; tokenDigest: string };
type Row = {
  input: string;
  principal: string;
  credential: string;
  desktop: string;
  status: Status;
  expires: number;
};
type Lease = { desktop: string; workspace: WorkspaceId; binding: string; expires: number };
const leaseMs = 6_000;
const requestMs = 60_000;
const receiptMs = 15 * 60_000;
const maxReceipts = 256;

export function initializeDesktopPresentation(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS desktop_presentation_lease (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), desktop TEXT NOT NULL,
      workspace TEXT NOT NULL, binding TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS desktop_presentation_receipts (
      principal TEXT NOT NULL, credential TEXT NOT NULL, submission TEXT NOT NULL,
      desktop TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY (principal, submission)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS desktop_presentation_expiry ON desktop_presentation_receipts(expires);
  `);
}

export class DesktopPresentation {
  constructor(private readonly database: DatabaseSync, private readonly transaction: <T>(write: () => T) => T) {}

  submit(actor: Actor, input: DesktopPresentationRequest, current: () => boolean, now = Date.now()) {
    return this.transaction(() => {
      if (!current()) return;
      this.database.prepare("DELETE FROM desktop_presentation_receipts WHERE expires < ?").run(now - receiptMs);
      const previous = this.row(actor, input.submissionId);
      if (previous) {
        if (previous.credential !== actor.tokenDigest || previous.input !== JSON.stringify(input)) return;
        return this.receipt(previous, now);
      }
      const lease = this.lease();
      const count = this.database.prepare("SELECT count(*) AS count FROM desktop_presentation_receipts").get();
      if (Number(count?.count) >= maxReceipts) {
        return { workspaceId: input.workspaceId, submissionId: input.submissionId, status: "unavailable" as const };
      }
      const desktop = lease && lease.expires > now && lease.workspace === input.workspaceId ? lease.desktop : "";
      const status = desktop ? "pending" : "unavailable";
      if (desktop) {
        this.database.prepare("UPDATE desktop_presentation_receipts SET status = 'replaced' WHERE desktop = ? AND status IN ('pending', 'displayed') AND expires > ?")
          .run(desktop, now);
      }
      this.database.prepare(`INSERT INTO desktop_presentation_receipts
        (principal, credential, submission, desktop, input, status, expires) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(actor.principalId, actor.tokenDigest, input.submissionId, desktop, JSON.stringify(input), status, now + requestMs);
      return { workspaceId: input.workspaceId, submissionId: input.submissionId, status };
    });
  }

  read(actor: Actor, workspaceId: WorkspaceId, submissionId: string, mayPresent: (input: DesktopPresentationRequest) => boolean, now = Date.now()) {
    const row = this.row(actor, submissionId);
    if (!row || row.credential !== actor.tokenDigest || now > row.expires + receiptMs) return;
    const input = this.input(row);
    if (input.workspaceId === workspaceId && mayPresent(input)) return this.receipt(row, now);
  }

  questionForReader(actor: Actor, workspaceId: WorkspaceId, submissionId: string, now = Date.now()) {
    const row = this.row(actor, submissionId);
    if (!row || row.credential !== actor.tokenDigest || now > row.expires + receiptMs) return;
    const input = this.input(row);
    if (input.workspaceId === workspaceId && input.target === "worker_question") return input;
  }

  questionForDesktop(desktop: string, workspace: WorkspaceId, binding: string, submissionId?: string, now = Date.now()) {
    const lease = this.lease();
    if (!lease || lease.desktop !== desktop || lease.workspace !== workspace || lease.binding !== binding || lease.expires <= now) return;
    const row = this.activeRow(desktop, now, submissionId);
    if (!row) return;
    const input = this.input(row);
    if (input.workspaceId === workspace && input.target === "worker_question") {
      return { actor: { principalId: row.principal, tokenDigest: row.credential }, input };
    }
  }

  poll(desktop: string, workspace: WorkspaceId, binding: string, authorized: (actor: Actor, input: DesktopPresentationRequest) => boolean | undefined,
    now = Date.now()) {
    return this.transaction(() => {
      const lease = this.lease();
      if (lease && lease.expires > now && lease.desktop !== desktop) return;
      const sameDesktop = lease?.desktop === desktop && lease.workspace === workspace && lease.binding === binding && lease.expires > now;
      if (!sameDesktop && lease) this.unavailable(lease.desktop);
      if (!sameDesktop || lease.expires - now <= leaseMs / 2) {
        this.database.prepare(`INSERT INTO desktop_presentation_lease (singleton, desktop, workspace, binding, expires) VALUES (1, ?, ?, ?, ?)
          ON CONFLICT(singleton) DO UPDATE SET desktop = excluded.desktop, workspace = excluded.workspace,
          binding = excluded.binding, expires = excluded.expires`).run(desktop, workspace, binding, now + leaseMs);
      }
      const row = this.activeRow(desktop, now);
      if (!row) return { offer: null };
      const input = this.input(row);
      const actor = { principalId: row.principal, tokenDigest: row.credential };
      const displayed = row.status === "displayed";
      if (displayed && input.target !== "worker_question") return { offer: null };
      const allowed = input.workspaceId === workspace ? authorized(actor, input) : false;
      // Another submission may arrive while the host proves the previous native question.
      if (allowed === undefined) return { offer: null };
      if (displayed) {
        if (allowed) {
          return { offer: null, displayedQuestion: input.submissionId };
        }
        this.database.prepare("UPDATE desktop_presentation_receipts SET status = 'unavailable' WHERE principal = ? AND submission = ?")
          .run(row.principal, input.submissionId);
        return { offer: null };
      }
      if (!allowed) {
        this.unavailable(desktop);
        return { offer: null };
      }
      return { offer: { workspaceId: workspace, submissionId: input.submissionId, target: input.target,
        reviewId: input.reviewId, questionId: input.questionId } };
    });
  }

  acknowledge(desktop: string, workspace: WorkspaceId, binding: string, submissionId: string, status: "displayed" | "dismissed",
    authorized: (actor: Actor, input: DesktopPresentationRequest) => boolean | undefined, now = Date.now()) {
    return this.transaction(() => {
      const lease = this.lease();
      if (!lease || lease.desktop !== desktop || lease.workspace !== workspace || lease.binding !== binding || lease.expires <= now) return false;
      const row = this.activeRow(desktop, now, submissionId);
      if (!row || !authorized({ principalId: row.principal, tokenDigest: row.credential }, this.input(row))) return false;
      this.database.prepare(`UPDATE desktop_presentation_receipts SET status = ? WHERE principal = ? AND submission = ?`)
        .run(status, row.principal, submissionId);
      return true;
    });
  }

  leave(desktop: string) {
    this.transaction(() => {
      this.unavailable(desktop);
      this.database.prepare("DELETE FROM desktop_presentation_lease WHERE desktop = ?").run(desktop);
    });
  }

  private unavailable(desktop: string) {
    this.database.prepare(`UPDATE desktop_presentation_receipts SET status = 'unavailable' WHERE desktop = ?
      AND (status = 'pending' OR (status = 'displayed' AND json_extract(input, '$.target') = 'worker_question'))`).run(desktop);
  }

  private row(actor: Actor, submissionId: string) {
    return this.database.prepare(`SELECT input, principal, credential, desktop, status, expires
      FROM desktop_presentation_receipts WHERE principal = ? AND submission = ?`).get(actor.principalId, submissionId) as Row | undefined;
  }

  private activeRow(desktop: string, now: number, submissionId?: string) {
    return this.database.prepare(`SELECT input, principal, credential, desktop, status, expires
      FROM desktop_presentation_receipts WHERE desktop = ? AND status IN ('pending', 'displayed') AND expires > ?
        AND (? IS NULL OR submission = ?)`).get(desktop, now, submissionId ?? null, submissionId ?? null) as Row | undefined;
  }

  private input(row: Row) {
    return desktopPresentationSchema.parse(JSON.parse(row.input));
  }

  private receipt(row: Row, now: number) {
    const { workspaceId, submissionId } = this.input(row);
    let { status } = row;
    if (status === "pending") {
      const lease = this.lease();
      if (row.expires <= now) status = "expired";
      else if (!lease || lease.expires <= now || lease.desktop !== row.desktop || lease.workspace !== workspaceId) status = "unavailable";
    }
    return { workspaceId, submissionId, status };
  }

  private lease() {
    return this.database.prepare("SELECT desktop, workspace, binding, expires FROM desktop_presentation_lease WHERE singleton = 1").get() as Lease | undefined;
  }
}
