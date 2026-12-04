import { Component, DestroyRef, computed, inject, input, linkedSignal, signal } from "@angular/core";
import type { GuidedWorkerReview } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../native/workspace-operator.service";
import { ButtonAtom } from "../button/button-atom.component";

@Component({
  selector: "praxis-guided-worker",
  imports: [ButtonAtom],
  templateUrl: "./guided-worker-molecule.component.html",
  styleUrl: "./guided-worker-molecule.component.css",
})
export class GuidedWorkerMolecule {
  readonly workspaceId = input.required<string>();
  readonly parentBusy = input.required<() => boolean>();
  readonly busy = signal(false);
  protected readonly disabled = computed(() => this.busy() || this.parentBusy()());
  protected readonly selected = linkedSignal({ source: this.workspaceId, computation: () => false });
  protected readonly notice = linkedSignal({ source: this.workspaceId, computation: () => "" });
  protected readonly review = linkedSignal({ source: this.workspaceId, computation: (): GuidedWorkerReview | null => null });
  private readonly bridge = inject(DesktopBridge);
  private readonly access = inject(WorkspaceOperatorService);
  private readonly destroyed = inject(DestroyRef);

  protected async reviewWorker(): Promise<void> {
    await this.run(async (current, workspaceId) => {
      const [setup, selection] = await Promise.all([
        this.bridge.inspectSetup(),
        this.bridge.managerDelegation({ kind: "read_profile", workspaceId }),
      ]);
      if (!current()) return;
      if (setup.status === "error") {
        this.notice.set(setup.error.message);
        return;
      }
      if (selection.status === "error") {
        this.notice.set(selection.error.message);
        return;
      }
      if (selection.data.workspaceId !== workspaceId) return;
      if (selection.data.profile) {
        this.selected.set(["ready", "checkout_required"].includes(selection.data.availability));
        this.notice.set(this.selected() ? "" : "Verify the workspace’s saved Worker in Settings.");
        return;
      }
      this.review.set(setup.data.guidedWorker ?? null);
      if (!this.review()) this.notice.set("Connect a supported model for the Setup Worker, then retry.");
    });
  }

  protected cancelReview(): void {
    if (this.disabled()) return;
    this.review.set(null);
    this.notice.set("");
  }

  protected async approveWorker(): Promise<void> {
    const review = this.review();
    if (!review?.reviewId || review.status !== "available") return;
    const reviewId = review.reviewId;
    await this.run(async (current) => {
      const result = await this.bridge.applySetup({
        approved: true, provider: null, agentImport: null, guidedWorker: reviewId,
      }, () => {});
      if (!current()) return;
      if (result.status === "error") {
        this.notice.set(result.error.message);
        return;
      }
      const observed = result.data.guidedWorker;
      if (observed?.reviewId !== reviewId || observed.name !== review.name) {
        this.review.set(null);
        this.notice.set(result.data.problem || "The Worker review changed. Review it again.");
        return;
      }
      this.review.set(observed);
      this.notice.set(observed.problem ?? "");
    });
  }

  protected async selectWorker(): Promise<void> {
    const review = this.review();
    if (review?.status !== "ready" || !review.identity) return;
    const expectedIdentity = review.identity;
    await this.run(async (current, workspaceId) => {
      const result = await this.bridge.managerDelegation({
        kind: "select_profile", workspaceId, profile: review.name, preserveExisting: true, expectedIdentity,
      });
      if (!current()) return;
      if (result.status === "error") {
        this.notice.set(result.error.message);
        return;
      }
      if (result.data.workspaceId !== workspaceId || result.data.profile?.name !== review.name ||
          result.data.profile.model !== review.model || result.data.profile.provider !== review.provider ||
          !["ready", "checkout_required"].includes(result.data.availability)) {
        this.notice.set("Praxis could not verify the selected Worker. Review it again.");
        this.review.set(null);
        return;
      }
      this.selected.set(true);
    });
  }

  private async run(operation: (current: () => boolean, workspaceId: string) => Promise<void>): Promise<void> {
    if (this.disabled()) return;
    const workspaceId = this.workspaceId();
    const current = () => !this.destroyed.destroyed && this.workspaceId() === workspaceId;
    this.busy.set(true);
    this.notice.set("");
    try {
      const workspace = await this.access.readSelectedWorkspace();
      if (!current()) return;
      if (workspace?.id !== workspaceId) {
        this.review.set(null);
        this.notice.set("Open the selected workspace before checking its dedicated Worker.");
        return;
      }
      await operation(current, workspaceId);
    } catch {
      if (current()) this.notice.set("Praxis could not check the dedicated Worker. Try again.");
    } finally {
      this.busy.set(false);
    }
  }
}
