import { Component, computed, effect, inject, input, signal } from "@angular/core";
import type { KnowledgeFact_Serialize, KnowledgeFactStatus, ProjectKnowledgeRequest_Deserialize, ProjectKnowledgeView_Serialize } from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../../native/workspace-operator.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";

@Component({
  selector: "praxis-project-knowledge",
  imports: [ButtonAtom],
  templateUrl: "./project-knowledge-molecule.component.html",
  styleUrl: "./project-knowledge-molecule.component.css",
})
export class ProjectKnowledgeMolecule {
  private readonly desktop = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private attempt = 0;
  private currentWorkspace = "";
  readonly workspaceId = input.required<string>();
  protected readonly expanded = signal(false);
  protected readonly view = signal<ProjectKnowledgeView_Serialize | null>(null);
  protected readonly repositoryId = signal("");
  protected readonly checkoutId = signal("");
  protected readonly busy = signal(false);
  protected readonly message = signal("");
  protected readonly repository = computed(() => this.view()?.repositories.find(({ id }) => id === this.repositoryId()));
  protected readonly statuses: Record<KnowledgeFactStatus, string> = {
    declared: "Declared", observed: "Observed", inferred: "Inferred", confirmed: "Confirmed", unknown: "Unknown",
  };

  constructor() {
    effect(() => {
      const id = this.workspaceId();
      if (id === this.currentWorkspace) return;
      this.currentWorkspace = id;
      this.reset();
    });
  }

  protected toggle(): void {
    if (this.expanded()) {
      this.reset();
      return;
    }
    this.expanded.set(true);
    this.load(null);
  }

  protected chooseRepository(id: string): void {
    if (this.busy()) return;
    this.repositoryId.set(id);
    this.checkoutId.set(this.repository()?.checkouts[0]?.id ?? "");
    this.load(id || null);
  }

  protected refresh(): void {
    const repositoryId = this.repositoryId();
    const checkoutId = this.checkoutId();
    if (!repositoryId || !checkoutId) return;
    void this.request({ action: "refresh", data: { workspaceId: this.workspaceId(), repositoryId, checkoutId } }, "Git evidence refreshed.");
  }

  protected confirm(fact: KnowledgeFact_Serialize): void {
    const inspection = this.view()?.inspection;
    if (!inspection?.fresh || inspection.checkoutId !== this.checkoutId() || fact.status === "unknown" || fact.status === "confirmed") return;
    const { repositoryId, checkoutId, fingerprint } = inspection;
    void this.request({ action: "confirm", data: { workspaceId: this.workspaceId(), repositoryId, checkoutId, fingerprint, factId: fact.id } },
      "Fact confirmed on this device.");
  }

  protected targetLabel(repositoryId: string): string {
    return this.view()?.repositories.find(({ id }) => id === repositoryId)?.alias ?? repositoryId;
  }

  private reset(): void {
    this.attempt += 1;
    this.expanded.set(false);
    this.view.set(null);
    this.repositoryId.set("");
    this.checkoutId.set("");
    this.busy.set(false);
    this.message.set("");
  }

  private load(repositoryId: string | null): void {
    void this.request({ action: "read", data: { workspaceId: this.workspaceId(), repositoryId } });
  }

  private async request(request: ProjectKnowledgeRequest_Deserialize, success = ""): Promise<void> {
    if (this.busy() || !this.operator.canRead("workspaces")) return;
    const attempt = ++this.attempt;
    const workspaceId = this.workspaceId();
    this.busy.set(true);
    this.message.set(request.action === "refresh" ? "Inspecting the selected Git revision…" : "");
    const current = () => attempt === this.attempt && workspaceId === this.workspaceId() && this.operator.canRead("workspaces");
    try {
      const result = await this.desktop.workspaceProjectKnowledge(request);
      if (!current()) return;
      if (result.status === "error") {
        if (request.action === "read") this.view.set(null);
        this.message.set(result.error.message);
        return;
      }
      this.view.set(result.data);
      if (result.data.inspection) this.checkoutId.set(result.data.inspection.checkoutId);
      this.message.set(success);
    } catch {
      if (current()) this.message.set("Project knowledge is unavailable.");
    } finally {
      if (attempt === this.attempt) this.busy.set(false);
    }
  }
}
