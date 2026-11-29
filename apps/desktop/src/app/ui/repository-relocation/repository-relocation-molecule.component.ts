import { afterNextRender, Component, computed, DestroyRef, effect, ElementRef, inject, Injector, input, output, signal, untracked, viewChild } from "@angular/core";
import type { Signal } from "@angular/core";
import type { MoveChoice, RecoveryChoice, RelocationRegistry, RelocationRequest, RelocationStatus } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../native/workspace-operator.service";
import { ButtonAtom } from "../button/button-atom.component";

@Component({
  selector: "praxis-repository-relocation",
  imports: [ButtonAtom],
  templateUrl: "./repository-relocation-molecule.component.html",
  styleUrl: "./repository-relocation-molecule.component.css",
})
export class RepositoryRelocationMolecule {
  readonly workspaceId = input.required<string>();
  readonly parentBusy = input.required<Signal<boolean>>();
  readonly accessLost = output<void>();
  private readonly bridge = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private readonly injector = inject(Injector);
  private readonly reviewHeading = viewChild<ElementRef<HTMLElement>>("reviewHeading");
  private readonly registry = signal<RelocationRegistry | null>(null);
  private attempt = 0;
  readonly working = signal(false);
  protected readonly disabled = computed(() => this.working() || this.parentBusy()());
  protected readonly selected = signal("");
  protected readonly notice = signal("");
  protected readonly repositories = computed(() => this.registry()?.repositories ?? []);
  protected readonly plan = computed(() => {
    const plans = this.registry()?.plans.filter(({ checkoutId }) => checkoutId === this.selected()) ?? [];
    return plans.find(({ status }) => status === "recovery" || status === "moving") ?? plans[0];
  });
  protected readonly states: Record<RelocationStatus, string> = {
    review: "Awaiting your decision",
    skipped: "Kept at its original path",
    moving: "Relocation is in progress",
    recovery: "Verification or restoration is required",
    completed: "Move verified and registered",
    stale: "The plan needs a new review",
  };

  constructor() {
    inject(DestroyRef).onDestroy(() => { this.attempt += 1; });
    effect(() => {
      const id = this.workspaceId();
      untracked(() => {
        this.attempt += 1;
        this.working.set(false);
        this.registry.set(null);
        this.selected.set("");
        void this.request({ action: "read", data: { id } }, "Loading registered checkouts…");
      });
    });
  }

  protected select(value: string): void {
    if (!this.disabled()) this.selected.set(value);
  }

  protected reload(): void {
    void this.request({ action: "read", data: { id: this.workspaceId() } }, "Loading the saved relocation state…");
  }

  protected review(): void {
    const checkoutId = this.selected();
    const repository = this.repositories().find(({ checkouts }) => checkouts.some(({ id }) => id === checkoutId));
    if (!repository || this.pendingRecovery()) return;
    void this.request({
      action: "plan", data: { id: this.workspaceId(), repositoryId: repository.id, checkoutId },
    }, "Checking the checkout and destination…");
  }

  protected decide(choice: MoveChoice): void {
    const plan = this.plan();
    if (plan?.status !== "review" || (choice === "move" && plan.blockers.length)) return;
    void this.request({
      action: "decide", data: { id: this.workspaceId(), planId: plan.planId, digest: plan.digest, choice },
    }, choice === "move" ? "Moving and verifying the checkout…" : "Saving your decision…");
  }

  protected recover(choice: RecoveryChoice): void {
    const plan = this.plan();
    if (plan?.status !== "recovery") return;
    void this.request({
      action: "recover", data: { id: this.workspaceId(), planId: plan.planId, digest: plan.digest, choice },
    }, choice === "verify" ? "Verifying both locations…" : "Restoring and verifying the original location…");
  }

  protected pendingRecovery(): boolean {
    const status = this.plan()?.status;
    return status === "moving" || status === "recovery";
  }

  private current(attempt: number, id: string): boolean {
    return attempt === this.attempt && id === this.workspaceId() && this.operator.canRead("workspaces");
  }

  private async request(request: RelocationRequest, progress: string): Promise<void> {
    if (this.disabled() || !this.operator.canRead("workspaces")) return;
    const attempt = ++this.attempt;
    const id = request.data.id;
    this.working.set(true);
    this.notice.set(progress);
    try {
      const result = await this.bridge.workspaceRelocation(request);
      if (!this.current(attempt, id)) return;
      if (result.status === "error") {
        if (this.clearDenied(result.error.code)) return;
        if (request.action !== "read") await this.refresh(attempt, id);
        if (this.current(attempt, id)) this.notice.set(result.error.message);
        return;
      }
      if (result.data.stage === "registry") {
        const registry = result.data.data;
        this.registry.set(registry);
        if (!this.selected()) {
          const unfinished = registry.plans.find(({ status }) => status === "recovery" || status === "moving");
          if (unfinished) this.selected.set(unfinished.checkoutId);
        }
      } else {
        const plan = result.data.data;
        this.registry.update((registry) => registry && {
          ...registry, plans: [plan, ...registry.plans.filter(({ planId }) => planId !== plan.planId)],
        });
        if (plan.status === "completed") await this.refresh(attempt, id);
        if (this.current(attempt, id)) {
          afterNextRender({ write: () => this.reviewHeading()?.nativeElement.focus() }, { injector: this.injector });
        }
      }
      if (this.current(attempt, id)) this.notice.set("");
    } catch {
      if (this.current(attempt, id)) this.notice.set("The relocation request did not return. Reload the saved state before retrying.");
    } finally {
      if (attempt === this.attempt) this.working.set(false);
    }
  }

  private async refresh(attempt: number, id: string): Promise<void> {
    const result = await this.bridge.workspaceRelocation({ action: "read", data: { id } });
    if (this.current(attempt, id) && result.status === "ok" && result.data.stage === "registry") {
      this.registry.set(result.data.data);
    } else if (this.current(attempt, id) && result.status === "error") {
      this.clearDenied(result.error.code);
    }
  }

  private clearDenied(code: string): boolean {
    if (code !== "denied" && code !== "locked") return false;
    this.registry.set(null);
    this.operator.lock("workspaces");
    this.accessLost.emit();
    return true;
  }
}
