import { Component, computed, inject, output, signal, viewChild } from "@angular/core";
import type { WorkspaceKind, WorkspaceRegistry } from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../../native/workspace-operator.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../../ui/operator-unlock/operator-unlock-molecule.component";
import { GuidedWorkerMolecule } from "../../../ui/prepared-worker/guided-worker-molecule.component";
import { ProjectPreparationMolecule } from "../../../ui/project-preparation/project-preparation-molecule.component";
import { RepositoryDiscoveryMolecule } from "../../../ui/repository-discovery/repository-discovery-molecule.component";
import { FirstTicketIntent } from "../../../ui/ticket-intake/first-ticket-intent.service";

@Component({
  selector: "praxis-workspace-enrollment",
  imports: [ButtonAtom, OperatorUnlockMolecule, RepositoryDiscoveryMolecule, ProjectPreparationMolecule, GuidedWorkerMolecule],
  templateUrl: "./workspace-enrollment-organism.component.html",
  styleUrl: "./workspace-enrollment-organism.component.css",
})
export class WorkspaceEnrollmentOrganism {
  readonly finished = output<void>();
  private readonly desktop = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private readonly firstTicket = inject(FirstTicketIntent);
  private attempt = 0;
  protected readonly registry = signal<WorkspaceRegistry | null>(null);
  protected readonly busy = signal(false);
  private readonly discovery = viewChild(RepositoryDiscoveryMolecule);
  private readonly preparation = viewChild(ProjectPreparationMolecule);
  private readonly guidedWorker = viewChild(GuidedWorkerMolecule);
  protected readonly discoveryBusy = computed(() => this.discovery()?.working() === true);
  private readonly preparationSaving = computed(() => this.preparation()?.saving() === true);
  private readonly workerBusy = computed(() => this.guidedWorker()?.busy() === true);
  protected readonly enrollmentBusy = computed(() => this.busy() || this.preparationSaving() || this.workerBusy());
  protected readonly preparationBlocked = computed(() => this.busy() || this.discoveryBusy() || this.workerBusy());
  protected readonly workerBlocked = computed(() => this.busy() || this.discoveryBusy() || this.preparationSaving());
  protected readonly notice = signal("");
  protected readonly name = signal("");
  protected readonly root = signal("");
  protected readonly kind = signal<WorkspaceKind>("personal");
  protected readonly finishedDiscovery = signal(false);

  constructor() {
    this.operator.connect("workspaces", {
      read: () => void this.load(() => this.desktop.readWorkspaceRegistry()),
      unlock: () => this.unlock(""),
      disconnect: () => {
        this.attempt += 1;
        this.busy.set(false);
        this.registry.set(null);
        this.name.set("");
        this.root.set("");
        this.kind.set("personal");
        this.notice.set("Workspace access is unavailable. Verify the local Manager connection and retry.");
      },
    });
  }

  protected unlock(credential: string): void {
    void this.load(() => this.desktop.unlockWorkspaceRegistry(credential), credential);
  }

  private async load(operation: () => ReturnType<DesktopBridge["readWorkspaceRegistry"]>, credential?: string) {
    if (this.enrollmentBusy() || (credential === undefined && !this.operator.canRead("workspaces"))) return false;
    if (credential !== undefined) this.operator.beginUnlock("workspaces", credential);
    const attempt = ++this.attempt;
    this.busy.set(true);
    this.notice.set("");
    try {
      const result = await operation();
      if (attempt !== this.attempt || (credential === undefined && !this.operator.canRead("workspaces"))) return false;
      if (result.status === "error") {
        if (result.error.code === "locked" || result.error.code === "denied") this.registry.set(null);
        this.notice.set(result.error.code === "locked" ? "" : result.error.message);
        return false;
      }
      if (credential !== undefined && !this.operator.acceptUnlock("workspaces", credential)) return false;
      if (!this.root()) this.root.set(result.data.defaultRoot);
      this.registry.set(result.data);
      const workspace = result.data.selected;
      if (workspace?.mode === "new" && workspace.onboarding?.discovery !== "skipped") this.firstTicket.begin(workspace.id);
      return true;
    } catch {
      if (this.attempt === attempt) this.notice.set("Workspace enrollment is unavailable. Try again.");
      return false;
    } finally {
      if (this.attempt === attempt) this.busy.set(false);
    }
  }

  protected create(event: SubmitEvent): void {
    event.preventDefault();
    const name = this.name().trim();
    const root = this.root().trim();
    if (!name || !root) return;
    void this.load(() => this.desktop.createWorkspace({ name, root, kind: this.kind(), mode: "new" }));
  }

  protected async pickFolder(): Promise<void> {
    if (this.busy() || !this.operator.canRead("workspaces")) return;
    const attempt = ++this.attempt;
    this.busy.set(true);
    try {
      const result = await this.desktop.pickWorkspaceRoot(this.root() || null);
      if (attempt !== this.attempt || !this.operator.canRead("workspaces")) return;
      if (result.status === "ok" && result.data) this.root.set(result.data);
      if (result.status === "error") this.notice.set(result.error.message);
    } catch {
      if (attempt === this.attempt) this.notice.set("The folder picker is unavailable.");
    } finally {
      if (attempt === this.attempt) this.busy.set(false);
    }
  }

  protected async defer(id: string): Promise<void> {
    if (this.discoveryBusy() || this.preparationSaving() || this.workerBusy()) return;
    if (await this.load(() => this.desktop.chooseWorkspaceOnboarding({ id, decision: "defer" }))) {
      this.firstTicket.clear(id);
      this.discovery()?.forgetAgreement();
      this.continue();
    }
  }

  protected continue(): void {
    if (this.preparationSaving() || this.workerBusy()) return;
    this.finishedDiscovery.set(true);
    this.finished.emit();
  }
}
