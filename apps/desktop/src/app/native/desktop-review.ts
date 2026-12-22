import { signal } from "@angular/core";
import type { DesktopUpdateInspection_Serialize as Inspection, DesktopAction, DesktopRequestReceipt_Serialize as Receipt, commands } from "../../generated/desktop-ipc";
import type { Claim, Finish, ReadSignIn } from "./models/desktop-review.model";
const same = (a: Receipt, b: Claim | Receipt) => a.submissionId === b.submissionId &&
  a.action === b.action && a.workspaceId === b.workspaceId;

const recoveryUnavailable = "Sign-in status unavailable. Check the original attempt in Setup, then choose Refresh.";
const queueLocked = "Desktop requests are locked. In Settings, choose Manage workspaces and open workspace preferences. Then refresh.";
const queueDenied = "Desktop request access was refused. Check operator access in Settings under Manage workspaces, then retry.";
const queueUnavailable = "Pending request list unavailable. Retry checks the list without running any requests.";
const expiredClaim = "The desktop request expired. Check the original action in the desktop before doing anything again.";

export class DesktopReview {
  readonly pending = signal<Receipt[]>([]);
  readonly selection = signal<Receipt | null>(null);
  readonly busy = signal(false);
  readonly message = signal("");
  readonly previous = signal<Pick<Receipt, "submissionId" | "action" | "workspaceId"> | null>(null);
  private remember(item: Pick<Receipt, "submissionId" | "action" | "workspaceId">) {
    const { submissionId, action, workspaceId } = item;
    this.previous.set({ submissionId, action, workspaceId });
  }

  private clearPrevious() {
    if (this.previous()) {
      this.previous.set(null);
      this.message.set("");
    }
  }
  private sequence = 0;
  private dismissedOutage = false;

  queueOffline() { return this.message() === queueUnavailable; }

  dismiss() {
    if (this.busy()) return;
    this.previous.set(null);
    this.dismissedOutage = this.queueOffline() || this.message() === queueDenied;
    this.message.set("");
  }

  async reviewNext() {
    const previous = this.previous();
    if (!previous || this.busy() || !this.pending().length) return;
    const generation = this.sequence + 1;
    await this.refresh();
    if (generation !== this.sequence || this.previous() !== previous || !this.pending().length) return;
    this.dismiss();
  }

  private readonly unconfirmed = new Map<string, Finish>();
  private signInDeadline = 0;
  private signIn?: { claim: Claim; attempt: number };

  private readonly invoke: typeof commands.reviewDesktopRequest;

  private readonly recoverSignIn?: ReadSignIn;

  constructor(invoke: typeof commands.reviewDesktopRequest, recoverSignIn?: ReadSignIn) {
    this.invoke = invoke;
    this.recoverSignIn = recoverSignIn;
  }

  async refresh(recover = false) {
    if (this.busy()) {
      // The Setup component can be destroyed while the native sign-in keeps running.
      const claim = this.signIn?.claim;
      if (claim && this.signInDeadline <= Date.now()) {
        this.signIn = undefined;
        await this.finish(claim, "interrupted");
      } else if (claim && this.recoverSignIn) {
        try { await this.codex({ action: "recover" }, this.recoverSignIn); }
        catch { if (this.signIn?.claim === claim) this.message.set(recoveryUnavailable); }
      }
      return;
    }
    const generation = ++this.sequence;
    try {
      if (recover && this.unconfirmed.size) {
        let expired = false;
        for (const [id, finish] of this.unconfirmed) {
          try {
            if (await this.record(finish) === "expired") expired = true;
            this.unconfirmed.delete(id);
          }
          catch { /* Keep the same receipt. Never rerun the native operation. */ }
          if (generation !== this.sequence) return;
        }
        this.message.set(expired ? expiredClaim : this.unconfirmed.size ? "Result unconfirmed. Verify the existing action in the desktop." :
          "The desktop result was recorded.");
      }
      const result = await this.invoke({ kind: "list" });
      if (generation !== this.sequence) return;
      if (result.status === "error" && (result.error.code === "locked" || result.error.code === "denied")) {
        const lost = this.pending().length > 0;
        this.clearPrevious();
        this.selection.set(null);
        this.pending.set([]);
        if (this.unconfirmed.size) {
          this.message.set("Result unconfirmed. Restore workspace access in Settings, then refresh to send only the receipt.");
        } else if (result.error.code === "locked") {
          // A manual session starts locked. Never treat normal first use as a host outage.
          if (lost || recover) this.message.set(queueLocked);
          else if (this.queueOffline() || this.message() === queueDenied) this.message.set("");
          this.dismissedOutage = false;
        } else if (!this.dismissedOutage || recover || lost) this.message.set(queueDenied);
        return;
      }
      if (result.status !== "ok" || !("items" in result.data)) throw new Error();
      this.dismissedOutage = false;
      if (this.queueOffline() || this.message() === queueLocked || this.message() === queueDenied) this.message.set("");
      const items = result.data.items.filter(row => row.status === "pending");
      const shown = this.selection() ?? this.pending()[0];
      const previous = this.previous();
      if (previous && items[0] && items[0].workspaceId !== previous.workspaceId) this.clearPrevious();
      this.pending.set(items);
      if (!this.previous() && shown && !items.some(row => same(row, shown))) {
        this.selection.set(null);
        if (items[0]?.workspaceId === shown.workspaceId) this.remember(shown);
        this.message.set("The request is no longer pending. Review the current workspace.");
      }
    } catch {
      if (generation !== this.sequence) return;
      this.clearPrevious();
      this.selection.set(null);
      this.pending.set([]);
      if (this.unconfirmed.size) {
        this.message.set("Result unconfirmed. Reconnect and refresh to send only the receipt.");
      } else if (!this.dismissedOutage || recover) this.message.set(queueUnavailable);
    }
  }

  arm(item: Receipt) {
    if (this.previous() || this.busy() || this.unconfirmed.has(item.submissionId) || this.signIn ||
        !this.pending().some(row => same(row, item))) return false;
    this.message.set("");
    this.selection.set(item);
    return true;
  }

  async decline(item: Receipt) {
    if (this.previous() || this.busy() || !this.pending().some(row => same(row, item))) return;
    this.busy.set(true);
    this.sequence++;
    try {
      const { action, submissionId, workspaceId } = item;
      const reply = await this.invoke({ kind: "decline", action, submissionId, workspaceId });
      if (reply.status !== "ok" || "items" in reply.data || !same(reply.data, item) || reply.data.status !== "declined")
        throw new Error();
      this.selection.set(null);
      this.pending.update(rows => rows.filter(row => !same(row, item)));
      this.remember(item);
      this.message.set("Request declined.");
    } catch { this.message.set("Decline unconfirmed. Refresh the request before continuing."); }
    finally { this.busy.set(false); }
  }

  private async begin(item: Receipt, update?: Inspection): Promise<Claim> {
    this.busy.set(true);
    this.sequence++;
    const { workspaceId, action, submissionId } = item;
    const claim = { workspaceId, action, submissionId, claimId: crypto.randomUUID() };
    try {
      const result = await this.invoke({ kind: "begin", ...claim, ...(update && { update }) });
      if (result.status !== "ok" || "items" in result.data || !same(result.data, item) || result.data.status !== "running")
        throw new Error();
      this.pending.update(rows => rows.filter(row => !same(row, item)));
      this.selection.set(null);
      this.remember(item);
      if (action === "setup_codex_sign_in") this.signInDeadline = result.data.expiresAt ?? 0;
      return claim;
    } catch {
      this.busy.set(false);
      this.selection.set(null);
      this.message.set("Review could not be confirmed. Refresh the request before continuing.");
      throw new Error("Desktop review was interrupted.");
    }
  }

  private async record(receipt: Finish) {
    const reply = await this.invoke(receipt);
    const isUpdate = receipt.action === "update_desktop" || receipt.action === "check_desktop_update";
    const status = isUpdate && ["verification_failed", "unavailable"].includes(receipt.outcome) ? "failed" :
      ["failed", "cancelled", "interrupted"].includes(receipt.outcome) ? receipt.outcome : "completed";
    if (reply.status !== "ok" || "items" in reply.data || !same(reply.data, receipt)) throw new Error();
    if (reply.data.status === "interrupted" && reply.data.outcome == null) return "expired";
    if (reply.data.status !== status || reply.data.outcome !== receipt.outcome) throw new Error();
    return "recorded";
  }

  private async finish(claim: Claim, outcome: string, success?: string) {
    const receipt: Finish = { kind: "finish", ...claim, outcome };
    try {
      const disposition = await this.record(receipt);
      this.message.set(disposition === "expired" ? expiredClaim :
        outcome === "installer_started" ? "Installer started. After Praxis reopens, check the installed version." :
        outcome === "verification_failed" ? "Update verification failed. Installation stopped. Check for updates again." :
        outcome === "unavailable" && /desktop_update|update_desktop/.test(claim.action) ? "Could not check the preview. Reconnect and request another check." :
        outcome === "interrupted" && claim.action === "update_desktop" ? "Installation unconfirmed. Reopen Praxis and check the installed version." :
        outcome === "interrupted" ? (claim.action === "setup_codex_sign_in"
          ? "Sign-in could not be confirmed. Review the original attempt in Setup."
          : "The action could not be confirmed. Check its desktop view before trying again.") :
        outcome === "failed" ? "The action failed. Check its desktop view." :
        outcome === "cancelled" ? "Action cancelled." : success ?? "The desktop result was recorded.");
    } catch {
      this.unconfirmed.set(claim.submissionId, receipt);
      this.message.set("Result unconfirmed. Reconnect and refresh to send only the receipt.");
    } finally { this.busy.set(false); }
  }

  async update(item: Receipt, update: Inspection, execute: (target: NonNullable<Inspection["target"]>) =>
    ReturnType<typeof commands.updateDesktop>) {
    if (item !== this.selection() || this.busy() ||
        (item.action !== "check_desktop_update" && item.action !== "update_desktop")) return;
    const claim = await this.begin(item, update);
    if (item.action === "check_desktop_update" || !update.target) {
      const version = "Praxis " + update.installedVersion;
      await this.finish(claim, update.state,
        update.target ? version + " is installed. " + update.target.version + " is available." :
        update.state === "current" ? version + " is up to date." :
        version + " is installed. In-app updates require the Windows x64 preview.");
      return;
    }
    try {
      const result = await execute(update.target);
      await this.finish(claim, result.status === "ok" ? "installer_started" :
        result.error.code === "denied" ? "verification_failed" : "failed");
    } catch { await this.finish(claim, "interrupted"); }
  }

  // A local lock belongs to the operator. Reporting it must never delay or veto it.
  async localLock(action: DesktopAction, execute: () => Promise<void>): Promise<void> {
    const item = this.selection();
    if (!item || item.action !== action || this.busy()) return execute();
    const completion = execute().then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
    const claim = await this.begin(item).catch(() => undefined);
    const result = await completion;
    if (claim) await this.finish(claim, result.ok ? "locked" : "failed");
    if (!result.ok) throw result.error;
  }

  async run<T>(action: DesktopAction, execute: () => Promise<T>, result: (value: T) => string | Promise<string>): Promise<T> {
    const item = this.selection();
    if (!item || item.action !== action) return execute();
    if (this.busy()) throw new Error("A desktop review is already in progress.");
    const claim = await this.begin(item);
    try {
      const value = await execute();
      await this.finish(claim, await result(value));
      return value;
    } catch (error) { await this.finish(claim, "failed"); throw error; }
  }

  async codex(request: Parameters<typeof commands.setupCodexSignIn>[0],
    execute: () => ReturnType<typeof commands.setupCodexSignIn>) {
    const item = this.selection();
    const start = request.action === "start" || request.action === "repair";
    const continuation = request.action === "status" || request.action === "cancel" || request.action === "recover";
    let claim: Claim;
    if (start && item?.action === "setup_codex_sign_in" && !this.busy()) claim = await this.begin(item);
    else if (continuation && this.signIn && (request.action === "recover" || this.signIn.attempt === request.attempt))
      claim = this.signIn.claim;
    else return execute();
    try {
      const result = await execute();
      // Setup keeps polling the original attempt if a status or cancel request was lost.
      // A late response from an earlier poll cannot settle a newer sign-in.
      if (continuation && this.signIn?.claim !== claim) return result;
      if (continuation && result.status !== "ok") {
        this.message.set(recoveryUnavailable);
        return result;
      }
      if (continuation && this.message() === recoveryUnavailable) this.message.set("");
      if (continuation && result.status === "ok" &&
          (result.data.stage === "idle" || result.data.attempt !== this.signIn?.attempt)) {
        this.signIn = undefined;
        await this.finish(claim, "interrupted");
        return result;
      }
      const stage = result.status === "ok" ? result.data.stage : "failed";
      if (result.status === "ok" && (stage === "preparing" || stage === "pending") && result.data.attempt !== null) {
        this.signIn = { claim, attempt: result.data.attempt };
      } else {
        this.signIn = undefined;
        await this.finish(claim, stage === "complete" ? "signed_in" : stage === "cancelled" ? "cancelled" :
          stage === "failed" ? "failed" : "needs_sign_in");
      }
      return result;
    } catch (error) {
      if (continuation) throw error;
      this.signIn = undefined;
      await this.finish(claim, "interrupted");
      throw error;
    }
  }
}
