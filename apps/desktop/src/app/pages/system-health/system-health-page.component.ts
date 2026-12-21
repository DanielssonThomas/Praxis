import { DatePipe } from "@angular/common";
import { Component, computed, DestroyRef, inject, signal } from "@angular/core";
import { RouterLink } from "@angular/router";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { HostLaunchService } from "../../native/host-launch.service";
import { ButtonAtom } from "../../../libs/ui/button";

import { boardCheckUnavailable, features, states, unverified, workspaceCheckUnavailable, type Health } from "../../../libs/system-health";
import type { HermesRecoveryStatus } from "../../../generated/desktop-ipc";

@Component({
  selector: "praxis-system-health",
  imports: [ButtonAtom, DatePipe, RouterLink],
  templateUrl: "./system-health-page.component.html",
  styleUrl: "./system-health-page.component.css",
})
export class SystemHealthPage {
  private readonly desktop = inject(DesktopBridge);
  private readonly host = inject(HostLaunchService);
  protected readonly snapshot = signal<Health | undefined>(undefined);
  protected readonly checking = signal(false);
  protected readonly exporting = signal(false);
  protected readonly result = signal("");
  protected readonly recovery = signal<HermesRecoveryStatus>("unavailable");
  protected readonly recoveryBusy = signal(false);
  protected readonly rows = computed(() => {
    const checks = this.snapshot()?.checks ?? [];
    const boards = checks.filter(check => check.id === "board");
    const boardReady = boards.length === 1 && boards[0].state === "ready";
    return checks.map(check => ({
      ...check, ...features[check.id], ...(check.state === "unverified" && unverified[check.id]),
      ...(check.state === "unavailable" && ["workers", "repositories", "worktrees", "approvals"].includes(check.id)
        && workspaceCheckUnavailable),
      ...(check.id === "worktrees" && !boardReady && ["unverified", "unavailable"].includes(check.state)
        && boardCheckUnavailable),
      status: states[check.state],
    }));
  });
  protected readonly available = this.desktop.available;
  protected readonly canRetry = this.host.canRetry;
  protected readonly time = signal(Math.floor(Date.now() / 1000));
  private destroyed = false;

  constructor() {
    const clock = setInterval(() => this.time.set(Math.floor(Date.now() / 1000)), 30_000);
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      clearInterval(clock);
    });
    if (this.available) void this.refresh();
  }

  protected async refresh(repair = false): Promise<void> {
    if (this.checking()) return;
    this.checking.set(true);
    this.result.set(repair ? "Retrying the local host…" : "Checking system health…");
    const before = this.snapshot();
    try {
      if (repair) await this.host.retry();
      let response = await this.desktop.inspectSystemHealth();
      if (repair) {
        for (let attempt = 0; attempt < 8 && !this.destroyed && response.status === "ok"
          && response.data.checks[0]?.state === "starting"; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 250));
          response = await this.desktop.inspectSystemHealth();
        }
      }
      if (response.status === "error") throw new Error("Unavailable diagnostic");
      const report = response.data;
      if (this.destroyed) return;
      if (report.checks[0]?.state === "ready") {
        await this.checkRecovery();
        await this.observeSetup(report);
      }
      if (this.destroyed) return;
      this.snapshot.set(report);
      const changes = before && report.checks.flatMap(check => {
        const previous = before.checks.find(entry => entry.id === check.id);
        return previous && previous.state !== check.state
          ? [`${features[check.id].label} changed from ${states[previous.state].toLowerCase()} to ${states[check.state].toLowerCase()}.`]
          : [];
      });
      this.result.set(changes?.join(" ") || (before ? "Checks finished. No availability changed." : "Checks finished."));
    } catch {
      if (!this.destroyed) this.result.set("The desktop could not read system health. The last results are unchanged and may be out of date. Run checks again to retry the read.");
    } finally {
      if (!this.destroyed) this.checking.set(false);
    }
  }

  protected async checkRecovery(approved = false): Promise<void> {
    if (this.recoveryBusy()) return;
    this.recoveryBusy.set(true);
    try {
      const response = await this.desktop.hermesRecovery(approved);
      if (!this.destroyed && response.status === "ok") {
        this.recovery.set(approved && response.data !== "ready" ? "failed" : response.data);
      } else if (approved && !this.destroyed) this.recovery.set("failed");
    } catch {
      if (approved && !this.destroyed) this.recovery.set("failed");
    } finally {
      if (!this.destroyed) this.recoveryBusy.set(false);
    }
  }

  private async observeSetup(report: Health): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const setup = await Promise.race([
        this.desktop.inspectSetup().catch(() => undefined),
        new Promise<undefined>(resolve => { timer = setTimeout(resolve, 2_000); }),
      ]);
      if (setup?.status !== "ok") return;
      for (const check of report.checks) {
        if (check.id === "provider" && setup.data.provider !== "ready") check.state = "unconfigured";
      }
    } finally {
      clearTimeout(timer);
    }
  }

  protected async exportHealth(): Promise<void> {
    const health = this.snapshot();
    if (!health || this.exporting()) return;
    this.exporting.set(true);
    try {
      const checks = health.checks.map(({ id, state, checkedAt, observedAt }) => ({ id, state, checkedAt, observedAt }));
      const result = await this.desktop.exportSystemHealth(checks);
      this.result.set(result.status === "error" ? result.error.message
        : result.data ? "Redacted diagnostics saved." : "Export canceled.");
    } catch {
      this.result.set("Praxis could not save the export. Try again.");
    } finally {
      this.exporting.set(false);
    }
  }
}
