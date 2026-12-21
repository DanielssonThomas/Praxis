import { afterRenderEffect, Component, computed, ElementRef, inject, signal, viewChild } from "@angular/core";
import type { ReportMetric, ReportPreferences, ReportResult } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../native/workspace-operator.service";
import { ButtonAtom } from "../../../libs/ui/button";
import { OperatorUnlockMolecule } from "../../../libs/ui/operator-unlock";
import {
  ReportChartMolecule,
  ReportPreferencesOrganism,
  reportMetrics,
  reportRanges,
} from "../../../libs/reports";

@Component({
  selector: "praxis-reports",
  imports: [ButtonAtom, OperatorUnlockMolecule, ReportChartMolecule, ReportPreferencesOrganism],
  templateUrl: "./reports-page.component.html",
  styleUrl: "./reports-page.component.css",
})
export class ReportsPage {
  private readonly bridge = inject(DesktopBridge);
  private readonly access = inject(WorkspaceOperatorService);
  private readonly customizeButton = viewChild("customize", { read: ElementRef<HTMLButtonElement> });
  private readonly clearButton = viewChild("clear", { read: ElementRef<HTMLButtonElement> });
  private readonly keepButton = viewChild("keep", { read: ElementRef<HTMLButtonElement> });
  protected readonly native = this.bridge.available;
  protected readonly ranges = reportRanges;
  protected readonly report = signal<ReportResult | null>(null);
  protected readonly busy = signal(false);
  protected readonly status = signal(this.native ? "" : "Open the Praxis desktop app to view local reports.");
  protected readonly customizing = signal(false);
  protected readonly confirmingClear = signal(false);
  protected readonly draftMetrics = signal<ReportMetric[] | null>(null);

  private readonly visibleMetrics = computed(() => this.draftMetrics() ?? this.report()?.preferences.visibleMetrics ?? []);
  protected readonly activeMetrics = computed(() => {
    const visible = this.visibleMetrics();
    return reportMetrics.filter(({ metric }) => visible.includes(metric));
  });
  protected readonly exportAvailable = computed(() => {
    const preferences = this.report()?.preferences;
    return !!preferences?.allowExport && preferences.collectionEnabled && !this.busy();
  });

  constructor() {
    this.access.connect("reports", {
      read: () => this.request(() => this.bridge.readReports(this.report()?.days ?? 30)),
      unlock: () => this.unlock(""),
      disconnect: () => {
        this.resetReport();
        this.status.set("The local reports connection is unavailable.");
      },
    });
    afterRenderEffect(() => {
      if (this.confirmingClear()) this.keepButton()?.nativeElement.focus();
    });
  }

  protected unlock(credential: string): void {
    void this.request(() => this.bridge.unlockReports({ days: 30, credential }), "", credential);
  }

  protected async lock(): Promise<void> {
    if (this.busy()) return;
    this.access.lock("reports");
    this.busy.set(true);
    this.resetReport();
    this.status.set("");
    try {
      await this.bridge.lockReports();
    } catch {
      this.status.set("Local reports could not be locked.");
    } finally {
      this.busy.set(false);
    }
  }

  protected changeRange(select: HTMLSelectElement): void {
    void this.request(() => this.bridge.readReports(Number(select.value)));
  }

  protected toggleCustomization(): void {
    this.customizing.update((open) => !open);
    if (!this.customizing()) this.draftMetrics.set(null);
  }

  protected closeCustomization(event: Event): void {
    event.stopPropagation();
    this.toggleCustomization();
    this.customizeButton()?.nativeElement.focus();
  }

  protected async savePreferences(preferences: ReportPreferences): Promise<void> {
    const report = this.report();
    if (!report) return;
    const saved = await this.request(
      () => this.bridge.saveReportPreferences({ days: report.days, preferences }),
      "Report preferences saved.",
    );
    if (saved) this.draftMetrics.set(null);
  }

  protected keepHistory(event?: Event): void {
    event?.stopPropagation();
    this.confirmingClear.set(false);
    this.clearButton()?.nativeElement.focus();
  }

  protected clearHistory(): void {
    const report = this.report();
    if (!report?.preferences.allowClearHistory || !this.confirmingClear() || this.busy()) return;
    this.keepHistory();
    void this.request(() => this.bridge.clearReportHistory(report.days, { confirmed: true }), "Report history cleared.");
  }

  protected async exportReport(): Promise<void> {
    const report = this.report();
    if (!report || !this.exportAvailable()) return;
    const revision = this.bridge.workspaceRevision();
    try {
      await this.bridge.review.run("export_report", async () => {
        if (report !== this.report() || !this.exportAvailable() || revision !== this.bridge.workspaceRevision())
          throw new Error("Report access changed.");
        this.download(report);
      }, () => "download_requested");
    } catch { this.status.set("Report export unavailable. Refresh Reports and review the current request."); }
  }

  private download(report: ReportResult) {
    const metrics = this.visibleMetrics();
    const buckets = report.buckets.map(({ day, metrics: values }) => ({
      day, metrics: Object.fromEntries(metrics.map((metric) => [metric, values[metric] ?? null])),
    }));
    const blob = new Blob([JSON.stringify({ days: report.days, buckets }, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "praxis-report.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
  }

  private resetReport(): void {
    this.report.set(null);
    this.draftMetrics.set(null);
    this.customizing.set(false);
    this.confirmingClear.set(false);
  }

  private async request(
    work: () => ReturnType<DesktopBridge["readReports"]>, success = "", credential?: string,
  ): Promise<boolean> {
    if (this.busy() || (credential === undefined && !this.access.canRead("reports"))) return false;
    if (credential !== undefined) this.access.beginUnlock("reports", credential);
    this.busy.set(true);
    this.status.set("Loading reports…");
    try {
      const result = await work();
      if (result.status === "error") {
        const { code, message } = result.error;
        const unavailable = this.access.isManaged("reports") && (code === "unavailable" || code === "setup_required");
        if (code === "locked" || code === "denied" || unavailable) this.resetReport();
        this.status.set(code === "locked" ? "" : message);
        return false;
      }
      const authorized = credential === undefined
        ? this.access.canRead("reports") : this.access.acceptUnlock("reports", credential);
      if (!authorized) return false;
      this.report.set(result.data);
      this.status.set(success);
      return true;
    } catch {
      if (this.access.isManaged("reports")) this.resetReport();
      this.status.set("The local reports request did not complete.");
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
