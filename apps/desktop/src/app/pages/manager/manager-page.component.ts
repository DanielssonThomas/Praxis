import { Component, DestroyRef, computed, effect, inject, linkedSignal, untracked } from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { DispatcherTransferHold } from "../../native/dispatcher-transfer-hold.service";
import { HostLaunchService } from "../../native/host-launch.service";
import { FirstTicketIntent, TicketIntakeMolecule } from "../../../libs/ui/ticket-intake";
import { ButtonAtom } from "../../../libs/ui/button";
import { OperatorUnlockMolecule } from "../../../libs/ui/operator-unlock";
import {
  ManagerConversationOrganism,
  ManagerDelegationOrganism,
  ManagerBriefingMolecule,
  ManagerService,
  DispatcherTransferMolecule,
  WorkflowOrganism,
} from "../../../libs/manager";
import { ActivatedRoute, RouterLink } from '@angular/router';

@Component({
  selector: "praxis-manager",
  imports: [ManagerBriefingMolecule, ButtonAtom, RouterLink, OperatorUnlockMolecule, ManagerConversationOrganism, ManagerDelegationOrganism, DispatcherTransferMolecule, WorkflowOrganism, TicketIntakeMolecule],
  templateUrl: "./manager-page.component.html",
  styleUrl: "./manager-page.component.css",
})
export class ManagerPage {
  protected readonly manager = inject(ManagerService);
  protected readonly host = inject(HostLaunchService);
  private readonly dispatcherTransfer = inject(DispatcherTransferHold);
  protected readonly dispatcherWorkspace = linkedSignal<string | undefined, string>({
    source: this.manager.verifiedWorkspaceId,
    computation: (workspace, previous) => workspace ?? previous?.value ?? "local-operator-recovery",
  });
  private readonly firstTicket = inject(FirstTicketIntent);
  protected readonly canContinueFirstTicket = computed(() => {
    const workspaceId = this.manager.verifiedWorkspaceId();
    return !!workspaceId && this.firstTicket.workspaceId() === workspaceId;
  });
  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap);
  protected readonly operationsOpen = computed(() => this.query()?.get("operations") === "open");
  protected readonly heldTicket = computed(() => {
    const query = this.query();
    const workspaceId = this.manager.verifiedWorkspaceId();
    const board = query?.get("board"), nativeId = query?.get("ticket");
    if (workspaceId && query?.get("workspaceId") === workspaceId && board && nativeId) return { board, nativeId };
    return undefined;
  });

  constructor() {
    const visit = this.manager.prepareWorkspaceView();
    inject(DestroyRef).onDestroy(() => this.manager.leaveWorkspaceView(visit));
    effect(() => this.dispatcherTransfer.observeWorkspace(this.manager.verifiedWorkspaceId()));
    effect(() => {
      if (this.host.deviceOperator() && this.host.managerConnection() === "connected") {
        untracked(() => this.manager.unlockDevice(visit));
      } else {
        untracked(() => this.manager.revokeDevice());
      }
    });
  }
}
