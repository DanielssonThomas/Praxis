import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from "@angular/core";
import type { ManagerDelegationRequest_Deserialize, PreparedWorkerProfile } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { ButtonAtom } from "../button/button-atom.component";

@Component({
  selector: "praxis-prepared-worker",
  imports: [ButtonAtom],
  templateUrl: "./prepared-worker-molecule.component.html",
  styleUrl: "./prepared-worker-molecule.component.css",
})
export class PreparedWorkerMolecule {
  readonly workspaceId = input.required<string>();
  readonly parentBusy = input<() => boolean>();
  private readonly bridge = inject(DesktopBridge);
  private generation = 0;
  private readonly working = signal(false);
  protected readonly disabled = computed(() => this.working() || Boolean(this.parentBusy()?.()));
  protected readonly profile = signal<PreparedWorkerProfile | null>(null);
  protected readonly name = signal("");
  protected readonly notice = signal("");
  protected readonly unavailable = signal(false);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.generation++);
    effect(() => {
      const workspaceId = this.workspaceId();
      untracked(() => {
        this.generation++;
        this.profile.set(null);
        this.name.set("");
        this.unavailable.set(false);
        void this.apply({ kind: "read_profile", workspaceId });
      });
    });
  }

  protected select(event: SubmitEvent): void {
    event.preventDefault();
    const profile = this.name().trim();
    if (profile && !this.disabled()) void this.apply({ kind: "select_profile", workspaceId: this.workspaceId(), profile });
  }

  protected clear(): void {
    if (!this.disabled() && this.profile()) void this.apply({ kind: "select_profile", workspaceId: this.workspaceId(), profile: null });
  }

  private async apply(request: Extract<ManagerDelegationRequest_Deserialize, { kind: "read_profile" | "select_profile" }>): Promise<void> {
    const attempt = ++this.generation;
    this.working.set(true);
    this.notice.set("");
    try {
      const result = await this.bridge.managerDelegation(request);
      if (attempt !== this.generation || request.workspaceId !== this.workspaceId()) return;
      if (result.status === "error") {
        this.notice.set(result.error.message);
        return;
      }
      if (result.data.workspaceId !== request.workspaceId) return;
      this.profile.set(result.data.profile);
      this.name.set(result.data.profile?.name ?? "");
      this.unavailable.set(result.data.availability === "runtime_unavailable");
      const unqualified = result.data.availability === "profile_required" && result.data.profile;
      if (unqualified) this.notice.set("The saved worker profile changed. Verify it again before requesting new work.");
      else if (request.kind === "select_profile") this.notice.set(result.data.profile ? "Prepared worker profile selected." : "Prepared worker profile cleared.");
    } catch {
      if (attempt === this.generation) this.notice.set("The prepared worker preference could not be loaded.");
    } finally {
      if (attempt === this.generation) this.working.set(false);
    }
  }
}
