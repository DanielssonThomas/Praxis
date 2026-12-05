import { Component, inject, input, signal } from "@angular/core";
import type { StorageReviewChoice, StorageReviewReceipt, StorageReviewState } from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";

@Component({
  selector: "praxis-workspace-storage-review",
  imports: [ButtonAtom],
  templateUrl: "./workspace-storage-review-molecule.component.html",
  styleUrl: "./workspace-storage-review-molecule.component.css",
})
export class WorkspaceStorageReviewMolecule {
  private readonly bridge = inject(DesktopBridge);
  readonly workspaceId = input.required<string>();
  protected readonly expanded = signal(false);
  protected readonly busy = signal(false);
  protected readonly status = signal("");
  protected readonly receipts = signal<StorageReviewReceipt[]>([]);
  protected readonly labels: Record<StorageReviewState, string> = {
    pending: "Awaiting local review",
    observing: "Observing storage",
    denied: "Denied",
    observed: "Observation pass recorded",
    changed: "Scope changed. Request a fresh review.",
    interrupted: "Observation interrupted. Check storage before requesting another pass.",
  };

  protected async toggle(): Promise<void> {
    if (this.busy()) return;
    this.expanded.update(open => !open);
    if (this.expanded()) await this.refresh();
  }

  protected async refresh(): Promise<void> {
    if (this.busy()) return;
    const workspaceId = this.workspaceId();
    this.busy.set(true);
    this.status.set("");
    try {
      const result = await this.bridge.workspaceStorageReview({ kind: "read" });
      if (workspaceId !== this.workspaceId()) return;
      if (result.status === "error") this.status.set(result.error.message);
      else if (result.data.workspaceId === workspaceId) this.receipts.set(result.data.receipts);
    } catch { this.status.set("Workspace storage reviews are unavailable."); }
    finally { this.busy.set(false); }
  }

  protected async decide(receipt: StorageReviewReceipt, choice: StorageReviewChoice): Promise<void> {
    if (this.busy() || receipt.workspaceId !== this.workspaceId() || receipt.state !== "pending") return;
    this.busy.set(true);
    this.status.set("");
    try {
      const { workspaceId, receiptId, digest } = receipt;
      const result = await this.bridge.workspaceStorageReview({ kind: "decide", decision: { workspaceId, receiptId, digest, choice } });
      if (workspaceId !== this.workspaceId()) return;
      if (result.status === "error") this.status.set(result.error.message);
      else if (result.data.workspaceId === workspaceId) {
        const updated = result.data.receipts.find(row => row.receiptId === receiptId);
        if (updated) this.receipts.update(rows => rows.map(row => row.receiptId === receiptId ? updated : row));
      }
    } catch { this.status.set("The storage review could not be decided."); }
    finally { this.busy.set(false); }
  }
}
