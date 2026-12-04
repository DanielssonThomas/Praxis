import { Component, computed, inject, signal, viewChild } from "@angular/core";
import { FirstTicketIntent } from "../../ui/ticket-intake/first-ticket-intent.service";
import { TicketIntakeMolecule } from '../../ui/ticket-intake/ticket-intake-molecule.component';
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../ui/operator-unlock/operator-unlock-molecule.component";
import { KanbanBoardOrganism } from "./kanban-board-organism.component";
import { KanbanService } from "./kanban.service";

@Component({
  selector: "praxis-kanban",
  imports: [ButtonAtom, OperatorUnlockMolecule, KanbanBoardOrganism, TicketIntakeMolecule],
  providers: [KanbanService],
  templateUrl: "./kanban-template.component.html",
  styleUrl: "./kanban-template.component.css",
})
export class KanbanTemplate {
  protected readonly drafting = signal(false);
  protected readonly guiding = signal(false);
  protected readonly kanban = inject(KanbanService);
  private readonly intent = inject(FirstTicketIntent);
  private readonly board = viewChild(KanbanBoardOrganism);
  protected readonly firstRunWorkspace = computed(() => {
    const workspaceId = this.kanban.selectedWorkspaceId();
    return workspaceId && (this.intent.workspaceId() === workspaceId || this.kanban.firstTicket()) ? workspaceId : null;
  });
  protected readonly firstResult = computed(() => {
    const task = this.kanban.firstTicketTask();
    const first = this.kanban.firstTicket();
    const execution = task?.execution;
    const worker = execution?.worker;
    if (!task || !execution || execution.workspaceId !== this.firstRunWorkspace() || execution.board !== first?.board || !worker?.runId ||
        !["done", "archived"].includes(task.status) || !["done", "archived"].includes(worker.stage) || worker.retention === "unverified") return;
    const latest = worker.verification.filter(({ runId }) => runId === worker.runId)
      .reduce<(typeof worker.verification)[number] | undefined>((prior, entry) => !prior || entry.attempt > prior.attempt ? entry : prior, undefined);
    if (latest?.status === "complete" && latest.sourceIdentity) return { nativeId: task.nativeId, runId: worker.runId };
  });

  protected openFirstTicket(verified = false): void {
    const ticket = verified ? this.firstResult() : this.kanban.firstTicketTask();
    if (ticket && !this.kanban.busy() && this.firstRunWorkspace()) this.board()?.open(ticket.nativeId);
  }

  protected closeDraft(): void {
    this.drafting.set(false);
    this.guiding.set(false);
    void this.kanban.refresh();
  }
}
