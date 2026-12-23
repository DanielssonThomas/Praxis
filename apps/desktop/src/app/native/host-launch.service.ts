import { DestroyRef, Injectable, inject, signal } from "@angular/core";
import { DOCUMENT } from "@angular/common";
import { DesktopBridge, type ManagerConnection } from "./desktop-bridge.service";

const HEALTH_CHECK_INTERVAL_MS = 3_000;
const recoveryMessage = {
  previous: "Praxis kept the earlier Manager service because it could not verify a safe update. Check Activity and System health. If no work is active, close and reopen Praxis.",
  upgradeWork: "Praxis found unfinished work during the Manager update. Check Activity and Overview. Once work is complete, close and reopen Praxis.",
  unverified: "Praxis could not verify the Manager service. Check System health before restarting. Leave other processes running.",
  reopen: "The Manager service did not start. Close and reopen Praxis. If it still fails, check System health.",
  repair: "The Manager service files could not be verified. Check the Praxis installation before trying again.",
  pending: "A Manager or dispatcher change is pending. Finish the reviewed change before reconnecting.",
  probe: "Praxis could not reach Manager. It will check again. If this continues, open System health.",
  capabilities: "Praxis could not confirm Manager access and run controls. Check the Manager connection in Setup.",
};

@Injectable({ providedIn: "root" })
export class HostLaunchService {
  private readonly bridge = inject(DesktopBridge);
  private readonly document = inject(DOCUMENT);
  readonly native = this.bridge.available;
  readonly status = signal<string | null>("Starting the local Praxis host.");
  readonly runtimeVersion = signal<string | null>(null);
  readonly managerConnection = signal<ManagerConnection | null>(this.native ? null : "unconfigured");
  readonly managerRecovery = signal<string | null>(null);
  readonly deviceOperator = signal(false);
  readonly workspaceEnrollmentPending = signal(false);
  readonly canRetry = signal(false);
  readonly retrying = signal(false);
  private pendingCheck?: Promise<void>;
  private statusRevision = 0;
  private destroyed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly visibilityChanged = () => {
    clearTimeout(this.timer);
    if (!this.document.hidden) void this.refresh();
  };

  constructor() {
    if (!this.native) return;
    this.document.addEventListener("visibilitychange", this.visibilityChanged);
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      clearTimeout(this.timer);
      this.document.removeEventListener("visibilitychange", this.visibilityChanged);
    });
    this.visibilityChanged();
  }

  async retry(): Promise<void> {
    this.retrying.set(true);
    try {
      const result = await this.bridge.retryHost();
      if (result.status === "error") {
        this.reportFailure("The local Praxis host could not restart.");
        return;
      }
      await this.refresh();
    } catch {
      this.reportFailure("The local Praxis host could not restart.");
    } finally {
      this.retrying.set(false);
    }
  }

  refresh(): Promise<void> {
    if (!this.native || this.destroyed) return Promise.resolve();
    return this.pendingCheck ??= this.checkStatus();
  }

  confirmSetupConnection(): void {
    this.statusRevision += 1;
    this.status.set(null);
    this.managerRecovery.set(null);
    this.managerConnection.set("connected");
  }

  async refreshEnrollmentDecision(): Promise<boolean> {
    await this.pendingCheck;
    await this.refresh();
    return this.status() === null && this.managerConnection() === "connected";
  }

  private async checkStatus(): Promise<void> {
    const revision = this.statusRevision;
    let nextPoll = HEALTH_CHECK_INTERVAL_MS;
    try {
      const result = await this.bridge.hostStatus();
      if (revision !== this.statusRevision) return;
      if (result.status === "error") {
        const error = result.error;
        const known = error?.code === "host_unavailable" || error?.code === "host_timed_out"
          || error?.code === "invalid_host_response";
        this.reportFailure(known ? error.message : "The local Praxis host status is unavailable.");
        return;
      }
      const starting = result.data.stage === "starting";
      this.status.set(starting ? "Starting the local Praxis host." : null);
      this.runtimeVersion.set(result.data.nodeVersion);
      const recovery = result.data.managerRecovery;
      this.managerRecovery.set(!starting && result.data.managerConnection === "unavailable" && recovery
        ? recoveryMessage[recovery] : null);
      this.deviceOperator.set(result.data.deviceOperator === true);
      if (!starting) {
        this.workspaceEnrollmentPending.set(result.data.workspaceEnrollmentPending === true);
        this.managerConnection.set(result.data.managerConnection ?? "unavailable");
      }
      else if (this.managerConnection() !== null) this.managerConnection.set("unavailable");
      this.canRetry.set(false);
      nextPoll = result.data.retryAfterMs ?? nextPoll;
    } catch {
      if (revision === this.statusRevision) this.reportFailure("The local Praxis host status is unavailable.");
    } finally {
      this.pendingCheck = undefined;
      clearTimeout(this.timer);
      if (!this.destroyed && !this.document.hidden) {
        this.timer = setTimeout(() => { void this.refresh(); }, nextPoll);
      }
    }
  }

  private reportFailure(message: string): void {
    this.managerRecovery.set(null);
    this.status.set(message);
    this.runtimeVersion.set(null);
    this.managerConnection.set("unavailable");
    this.deviceOperator.set(false);
    this.canRetry.set(true);
  }
}
