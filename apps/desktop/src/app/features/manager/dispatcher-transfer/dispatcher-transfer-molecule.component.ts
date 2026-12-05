import { Component, DestroyRef, inject, input, linkedSignal, signal } from "@angular/core";
import type { DispatcherTransferApproval, DispatcherTransferView } from "../../../../generated/desktop-ipc";
import { DispatcherTransferHold } from "../../../native/dispatcher-transfer-hold.service";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";

@Component({
  selector: "praxis-dispatcher-transfer",
  imports: [ButtonAtom],
  templateUrl: "./dispatcher-transfer-molecule.component.html",
  styleUrl: "./dispatcher-transfer-molecule.component.css",
})
export class DispatcherTransferMolecule {
  readonly workspaceId = input.required<string>();
  readonly managerBusy = input(false);
  protected readonly transferBusy = signal(false);
  protected readonly review = linkedSignal({ source: this.workspaceId, computation: (): DispatcherTransferView | null => null });
  protected readonly notice = linkedSignal({ source: this.workspaceId, computation: () => "" });
  private readonly native = inject(DesktopBridge);
  private readonly hold = inject(DispatcherTransferHold);
  private readonly lifetime = inject(DestroyRef);

  protected async check(): Promise<void> {
    await this.request(null);
  }

  protected async approve(): Promise<void> {
    const review = this.review();
    if (!review || review.status === "complete") return;
    await this.request({ approved: true, id: review.id, proof: review.proof });
  }

  private async request(approval: DispatcherTransferApproval | null): Promise<void> {
    if (this.managerBusy() || this.transferBusy()) return;
    const workspace = this.workspaceId();
    this.transferBusy.set(true);
    if (approval) this.hold.begin(workspace);
    this.notice.set("");
    try {
      const result = await this.native.managerDispatcherTransfer(approval);
      if (this.lifetime.destroyed || this.workspaceId() !== workspace) return;
      if (result.status === "ok") {
        this.review.set(result.data);
      } else {
        this.review.set(null);
        this.notice.set(result.error.message);
      }
    } catch {
      if (!this.lifetime.destroyed && this.workspaceId() === workspace) {
        this.review.set(null);
        this.notice.set("Praxis could not check the dispatcher. Refresh the review.");
      }
    } finally {
      if (approval) this.hold.finish(workspace);
      this.transferBusy.set(false);
    }
  }
}
