import { Component, DestroyRef, effect, inject, untracked } from "@angular/core";
import { HostLaunchService } from "../../native/host-launch.service";
import { TicketIntakeMolecule } from '../../ui/ticket-intake/ticket-intake-molecule.component';
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../ui/operator-unlock/operator-unlock-molecule.component";
import { ManagerConversationOrganism } from "./conversation/manager-conversation-organism.component";
import { ManagerDelegationOrganism } from "./delegation/manager-delegation-organism.component";
import { ManagerService } from "./manager.service";
import { RouterLink } from '@angular/router';
import { WorkflowOrganism } from "./workflow/workflow-organism.component";

@Component({
  selector: "praxis-manager",
  imports: [ButtonAtom, RouterLink, OperatorUnlockMolecule, ManagerConversationOrganism, ManagerDelegationOrganism, WorkflowOrganism, TicketIntakeMolecule],
  templateUrl: "./manager-template.component.html",
  styleUrl: "./manager-template.component.css",
})
export class ManagerTemplate {
  protected readonly manager = inject(ManagerService);

  constructor() {
    const host = inject(HostLaunchService);
    const visit = this.manager.prepareWorkspaceView();
    inject(DestroyRef).onDestroy(() => this.manager.leaveWorkspaceView(visit));
    effect(() => {
      if (host.deviceOperator() && host.managerConnection() === "connected") {
        untracked(() => this.manager.unlockDevice(visit));
      } else {
        untracked(() => this.manager.revokeDevice());
      }
    });
  }
}
