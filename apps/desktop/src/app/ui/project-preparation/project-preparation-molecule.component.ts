import { Component, inject, signal } from "@angular/core";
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
  private readonly desktop = inject(DesktopBridge);
  protected readonly busy = signal(true);
  protected readonly mode = signal<ProjectPreparationMode>("on_demand");
  protected readonly saved = signal<ProjectPreparationMode>("on_demand");
  protected readonly notice = signal("");

  constructor() { void this.load(); }

  protected choose(value: string): void {
    if (value === "on_demand" || value === "compatible_downloads" || value === "evaluate_migration") {
      this.mode.set(value);
      this.notice.set("");
    }
  }

  protected async save(): Promise<void> {
    if (this.busy() || this.saved() === this.mode()) return;
    this.busy.set(true);
    try {
      const settings = await this.desktop.readSettings();
      if (settings.status === "error") { this.notice.set(settings.error.message); return; }
      const result = await this.desktop.saveSettings({ ...settings.data, projectPreparation: this.mode() });
      if (result.status === "error") { this.notice.set(result.error.message); return; }
      this.saved.set(result.data.projectPreparation ?? "on_demand");
      this.notice.set("Preparation default saved.");
    } catch {
      this.notice.set("The preparation default could not be saved.");
    } finally { this.busy.set(false); }
  }

  private async load(): Promise<void> {
    try {
      const result = await this.desktop.readSettings();
      if (result.status === "error") return;
      this.saved.set(result.data.projectPreparation ?? "on_demand");
      this.mode.set(this.saved());
    } catch { /* The optional preference does not block Setup or Workspaces. */ }
    finally { this.busy.set(false); }
  }
}
