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
  protected readonly collaboration = signal({ enabled: false, capacity: 2 });
  protected readonly collaborationEnabled = signal(false);
  protected readonly collaborationCapacity = signal(2);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.generation++);
    effect(() => {
      const workspaceId = this.workspaceId();
      untracked(() => {
        this.generation++;
        this.profile.set(null);
        this.name.set("");
        this.unavailable.set(false);
        this.collaboration.set({ enabled: false, capacity: 2 });
        this.collaborationEnabled.set(false);
        this.collaborationCapacity.set(2);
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

  protected saveCollaboration(event: SubmitEvent): void {
    event.preventDefault();
    const capacity = this.collaborationCapacity();
    if (!this.disabled() && Number.isInteger(capacity) && capacity >= 1 && capacity <= 4) {
      void this.apply({ kind: "select_collaboration", workspaceId: this.workspaceId(), enabled: this.collaborationEnabled(), capacity });
    }
  }

  private async apply(request: Extract<ManagerDelegationRequest_Deserialize,
    { kind: "read_profile" | "select_profile" | "select_collaboration" }>): Promise<void> {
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
      const preferences = result.data.collaboration ?? { enabled: false, capacity: 2 };
      this.collaboration.set(preferences);
      this.collaborationEnabled.set(preferences.enabled);
      this.collaborationCapacity.set(preferences.capacity);
      const unqualified = result.data.availability === "profile_required" && result.data.profile;
      if (unqualified) this.notice.set("The saved worker profile changed. Verify it again before requesting new work.");
      else if (request.kind === "select_profile") this.notice.set(result.data.profile ? "Prepared worker profile selected." : "Prepared worker profile cleared.");
      else if (request.kind === "select_collaboration") this.notice.set(preferences.enabled ? "Coordinated tasks enabled." : "Coordinated tasks disabled.");
    } catch {
      if (attempt === this.generation) this.notice.set("The prepared worker preference could not be loaded.");
    } finally {
      if (attempt === this.generation) this.working.set(false);
    }
  }
}
