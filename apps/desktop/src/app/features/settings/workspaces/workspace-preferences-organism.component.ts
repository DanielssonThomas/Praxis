import { Component, computed, inject, output, signal, viewChild } from "@angular/core";
import type { WorkspaceDiscoveryDecision, WorkspaceKind, WorkspaceRegistry, WorkspaceStatus } from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../../native/workspace-operator.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../../ui/operator-unlock/operator-unlock-molecule.component";
import { PreparedWorkerMolecule } from "../../../ui/prepared-worker/prepared-worker-molecule.component";
import { ProjectPreparationMolecule } from "../../../ui/project-preparation/project-preparation-molecule.component";
import { RepositoryDiscoveryMolecule } from "../../../ui/repository-discovery/repository-discovery-molecule.component";
import { RepositoryRelocationMolecule } from "../../../ui/repository-relocation/repository-relocation-molecule.component";
import { ProjectKnowledgeMolecule } from "./project-knowledge-molecule.component";
import { WorkspaceStorageReviewMolecule } from "./workspace-storage-review-molecule.component";

@Component({
  selector: "praxis-workspace-preferences",
  imports: [ButtonAtom, OperatorUnlockMolecule, RepositoryDiscoveryMolecule, RepositoryRelocationMolecule,
    ProjectKnowledgeMolecule, ProjectPreparationMolecule, PreparedWorkerMolecule, WorkspaceStorageReviewMolecule],
  templateUrl: "./workspace-preferences-organism.component.html",
  styleUrl: "./workspace-preferences-organism.component.css",
})
export class WorkspacePreferencesOrganism {
  private readonly bridge = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private attempt = 0;
  readonly selectedWorkspaceChange = output<string | null>();
  protected readonly native = this.bridge.available;
  protected readonly expanded = signal(false);
  protected readonly discoveryWorkspace = signal<string | null>(null);
  protected readonly relocationWorkspace = signal<string | null>(null);
  protected readonly busy = signal(false);
  private readonly relocation = viewChild(RepositoryRelocationMolecule);
  protected readonly locked = computed(() => this.busy() || this.relocation()?.working() === true);
  protected readonly feedback = signal("");
  protected readonly registry = signal<WorkspaceRegistry | null>(null);
  protected readonly name = signal("");
  protected readonly root = signal("");
  protected readonly kind = signal<WorkspaceKind>("personal");
  protected readonly statusLabels: Record<WorkspaceStatus, string> = {
    ready: "Ready", preparing: "Preparing", waiting: "Waiting for input",
    failed: "Failed", skipped: "Skipped", unavailable: "Unavailable",
  };

  constructor() {
    if (this.native) {
      this.operator.connect("workspaces", {
        read: () => { void this.request(() => this.bridge.readWorkspaceRegistry()); },
        unlock: () => this.unlock(""),
        disconnect: () => {
          this.attempt += 1;
          this.busy.set(false);
          this.registry.set(null);
          this.discoveryWorkspace.set(null);
          this.relocationWorkspace.set(null);
          this.name.set("");
          this.root.set("");
          this.kind.set("personal");
          this.feedback.set("The local workspace registry is unavailable.");
        },
      }, () => this.expanded());
    }
  }

  protected toggle(): void {
    if (!this.locked()) this.expanded.update((open) => !open);
  }

  protected unlock(credential: string): void {
    void this.request(() => this.bridge.unlockWorkspaceRegistry(credential), "", credential);
  }

  protected changeKind(value: string): void {
    if (!this.locked() && (value === "personal" || value === "work")) this.kind.set(value);
  }

  protected async pickRoot(): Promise<void> {
    if (this.locked() || !this.operator.canRead("workspaces")) return;
    const attempt = ++this.attempt;
    this.busy.set(true);
    this.feedback.set("");
    try {
      const selected = await this.bridge.pickWorkspaceRoot(this.root() || null);
      if (!this.isCurrent(attempt)) return;
      if (selected.status === "error") this.feedback.set(selected.error.message);
      else if (selected.data !== null) this.root.set(selected.data);
    } catch {
      if (this.isCurrent(attempt)) this.feedback.set("The folder picker is unavailable.");
    } finally {
      if (attempt === this.attempt) this.busy.set(false);
    }
  }

  protected async create(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (this.locked() || !this.name().trim() || !this.root()) return;
    const workspace = { name: this.name(), kind: this.kind(), root: this.root(), mode: "existing" as const };
    const saved = await this.request(() => this.bridge.createWorkspace(workspace), "Workspace created.");
    if (saved && saved === this.registry()) {
      this.name.set("");
      this.root.set(saved.defaultRoot);
    }
  }

  protected async select(selection: HTMLSelectElement): Promise<void> {
    const id = selection.value;
    if (!id || id === this.registry()?.selected?.id) return;
    await this.request(() => this.bridge.selectWorkspace({ id }), "Active workspace saved.");
    selection.value = this.registry()?.selected?.id ?? "";
  }

  protected choose(decision: WorkspaceDiscoveryDecision): void {
    const id = this.registry()?.selected?.id;
    if (id) void this.request(() => this.bridge.chooseWorkspaceOnboarding({ id, decision }));
  }

  protected toggleDiscovery(id: string): void {
    if (!this.locked()) this.discoveryWorkspace.update((open) => open === id ? null : id);
  }

  protected toggleRelocation(id: string): void {
    if (!this.locked()) this.relocationWorkspace.update((open) => open === id ? null : id);
  }

  protected refreshWorkspace(): void {
    void this.request(() => this.bridge.readWorkspaceRegistry());
  }

  protected relocationAccessLost(): void {
    this.registry.set(null);
    this.discoveryWorkspace.set(null);
    this.relocationWorkspace.set(null);
    this.feedback.set("Unlock workspaces to review the saved relocation state.");
  }

  private async request(
    operation: () => ReturnType<DesktopBridge["readWorkspaceRegistry"]>, success = "", credential?: string,
  ): Promise<WorkspaceRegistry | null> {
    if (this.locked() || (credential === undefined && !this.operator.canRead("workspaces"))) return null;
    if (credential !== undefined) this.operator.beginUnlock("workspaces", credential);
    const attempt = ++this.attempt;
    this.busy.set(true);
    this.feedback.set("Loading workspace preferences…");
    try {
      const result = await operation();
      if (!this.isCurrent(attempt, credential !== undefined)) return null;
      if (result.status === "error") {
        const { code, message } = result.error;
        if (code === "locked" || code === "denied") this.registry.set(null);
        this.feedback.set(code === "locked" ? "" : message);
        return null;
      }
      if (credential !== undefined && !this.operator.acceptUnlock("workspaces", credential)) {
        this.feedback.set("The local workspace registry is unavailable.");
        return null;
      }
      if (!this.root()) this.root.set(result.data.defaultRoot);
      this.registry.set(result.data);
      this.selectedWorkspaceChange.emit(result.data.selected?.id ?? null);
      this.feedback.set(success);
      return result.data;
    } catch {
      if (this.isCurrent(attempt, credential !== undefined)) this.feedback.set("Workspace preferences are unavailable.");
      return null;
    } finally {
      if (attempt === this.attempt) this.busy.set(false);
    }
  }

  private isCurrent(attempt: number, unlocking = false): boolean {
    // An authenticated unlock can replace a revoked scope. acceptUnlock checks current host access.
    return attempt === this.attempt && (unlocking || this.operator.canRead("workspaces"));
  }
}
