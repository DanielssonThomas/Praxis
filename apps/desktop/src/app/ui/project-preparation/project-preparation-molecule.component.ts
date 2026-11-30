import { Component, computed, inject, input, signal, type Signal } from "@angular/core";
import type { ProjectPreparationMode } from "../../../generated/desktop-ipc";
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
  private readonly loading = signal(true);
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
    return !this.busy() && (this.saved() !== this.mode() || (this.showCapacity() && this.savedCapacity() !== capacity))
      && (!this.showCapacity() || (Number.isInteger(capacity) && capacity >= 1 && capacity <= 4));
  }

  protected async save(): Promise<void> {
    if (!this.canSave()) return;
    const mode = this.mode();
    const capacity = this.showCapacity() ? this.capacity() : undefined;
    this.writing.set(true);
    try {
      const settings = await this.desktop.readSettings();
      if (settings.status === "error") { this.notice.set(settings.error.message); return; }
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

  private async load(): Promise<void> {
    try {
      const result = await this.desktop.readSettings();
      if (result.status === "error") return;
      this.saved.set(result.data.projectPreparation ?? "on_demand");
      this.mode.set(this.saved());
      this.savedCapacity.set(result.data.workerApplicationCapacity ?? 2);
      this.capacity.set(this.savedCapacity());
    } catch { /* The optional preference does not block Setup or Workspaces. */ }
    finally { this.loading.set(false); }
  }
}
