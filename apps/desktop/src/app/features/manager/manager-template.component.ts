import { Component, DestroyRef, computed, effect, inject, linkedSignal, untracked } from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { DispatcherTransferHold } from "../../native/dispatcher-transfer-hold.service";
import { HostLaunchService } from "../../native/host-launch.service";
import { FirstTicketIntent } from "../../ui/ticket-intake/first-ticket-intent.service";
import { TicketIntakeMolecule } from '../../ui/ticket-intake/ticket-intake-molecule.component';
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../ui/operator-unlock/operator-unlock-molecule.component";
import { ManagerConversationOrganism } from "./conversation/manager-conversation-organism.component";
import { ManagerDelegationOrganism } from "./delegation/manager-delegation-organism.component";
import { ManagerBriefingMolecule } from "./briefing/manager-briefing-molecule.component";
import { ManagerService } from "./manager.service";
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DispatcherTransferMolecule } from "./dispatcher-transfer/dispatcher-transfer-molecule.component";
import { WorkflowOrganism } from "./workflow/workflow-organism.component";

@Component({
  selector: "praxis-manager",
  imports: [ManagerBriefingMolecule, ButtonAtom, RouterLink, OperatorUnlockMolecule, ManagerConversationOrganism, ManagerDelegationOrganism, DispatcherTransferMolecule, WorkflowOrganism, TicketIntakeMolecule],
  templateUrl: "./manager-template.component.html",
  styleUrl: "./manager-template.component.css",
})
export class ManagerTemplate {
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
