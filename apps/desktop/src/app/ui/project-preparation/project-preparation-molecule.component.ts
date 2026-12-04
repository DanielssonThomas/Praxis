import { Component, computed, inject, input, signal, type Signal } from "@angular/core";
import type { ProjectPreparationMode } from "../../../generated/desktop-ipc";
import { ActivityNavigation } from "../../native/activity-navigation.service";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { ButtonAtom } from "../button/button-atom.component";


@Component({
  selector: "praxis-project-preparation",
  imports: [ButtonAtom],
  templateUrl: "./project-preparation-molecule.component.html",
  styleUrl: "./project-preparation-molecule.component.css",
})
export class ProjectPreparationMolecule {
  readonly showCapacity = input(false);
  readonly parentBusy = input<Signal<boolean>>();
  private readonly desktop = inject(DesktopBridge);
  protected readonly activity = inject(ActivityNavigation);
  protected readonly operationId = signal<string | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly failure = signal("");
  private readonly read = this.desktop.observedRead("preparation_preference");
  private readonly writing = signal(false);
  readonly saving = this.writing.asReadonly();
  protected readonly busy = computed(() => this.loading() || this.saving() || Boolean(this.parentBusy()?.()));
  protected readonly mode = signal<ProjectPreparationMode>("on_demand");
  protected readonly saved = signal<ProjectPreparationMode>("on_demand");
  protected readonly capacity = signal(2);
  protected readonly savedCapacity = signal(2);
  protected readonly notice = signal("");

  constructor() { void this.load(); }

  protected choose(value: string): void {
    if (this.busy()) return;
    if (value === "on_demand" || value === "compatible_downloads" || value === "evaluate_migration") {
      this.mode.set(value);
      this.notice.set("");
    }
  }

  protected changeCapacity(value: number): void {
    if (this.busy()) return;
    this.capacity.set(value);
    this.notice.set("");
  }

  protected canSave(): boolean {
    const capacity = this.capacity();
    return !this.failure() && !this.busy() && (this.saved() !== this.mode() || (this.showCapacity() && this.savedCapacity() !== capacity))
      && (!this.showCapacity() || (Number.isInteger(capacity) && capacity >= 1 && capacity <= 4));
  }

  protected async save(): Promise<void> {
    if (!this.canSave()) return;
    const mode = this.mode();
    const capacity = this.showCapacity() ? this.capacity() : undefined;
    this.writing.set(true);
    try {
      const settings = await this.desktop.readSettings();
      if (settings.status === "error") { this.failure.set("Settings could not be read before saving. No changes were written."); return; }
      const result = await this.desktop.saveSettings({ ...settings.data, projectPreparation: mode,
        ...(capacity === undefined ? {} : { workerApplicationCapacity: capacity }) });
      if (result.status === "error") { this.notice.set(result.error.message); return; }
      this.saved.set(result.data.projectPreparation ?? "on_demand");
      this.savedCapacity.set(result.data.workerApplicationCapacity ?? 2);
      this.notice.set("Preparation default saved.");
    } catch {
      this.notice.set("The preparation default could not be saved.");
    } finally { this.writing.set(false); }
  }

  protected async load(): Promise<void> {
    if (this.loading()) return;
    const retry = Boolean(this.failure());
    this.loading.set(true);
    try {
      const {result, details, historyUnavailable, operationId} = await this.read.run(() => this.desktop.readSettings());
      this.operationId.set(operationId);
      if (result.status === "error") { this.failure.set(details); return; }
      this.failure.set("");
      this.saved.set(result.data.projectPreparation ?? "on_demand");
      this.mode.set(this.saved());
      this.savedCapacity.set(result.data.workerApplicationCapacity ?? 2);
      this.capacity.set(this.savedCapacity());
      this.notice.set([retry ? "Saved preparation preferences restored." : "", historyUnavailable ? details : ""].filter(Boolean).join(" "));
    } catch { this.failure.set("Workspace Activity history unavailable."); }
    finally { this.loading.set(false); }
  }
}
