import { Component, computed, inject, signal, viewChild } from "@angular/core";
import { FirstTicketIntent } from "../../ui/ticket-intake/first-ticket-intent.service";
import { TicketIntakeMolecule } from '../../ui/ticket-intake/ticket-intake-molecule.component';
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../ui/operator-unlock/operator-unlock-molecule.component";
import { GuidedWorkerMolecule } from "../../ui/prepared-worker/guided-worker-molecule.component";
import { KanbanBoardOrganism } from "./kanban-board-organism.component";
import { KanbanService } from "./kanban.service";

@Component({
  selector: "praxis-kanban",
  imports: [ButtonAtom, OperatorUnlockMolecule, KanbanBoardOrganism, TicketIntakeMolecule, GuidedWorkerMolecule],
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
  private readonly workerSetup = viewChild(GuidedWorkerMolecule);
  protected readonly workerSetupBusy = computed(() => this.workerSetup()?.busy() === true);
  protected readonly workerSetupBlocked = computed(() => this.kanban.busy() || this.drafting() || this.guiding());
  protected readonly firstRunWorkspace = computed(() => {
    const workspaceId = this.kanban.selectedWorkspaceId();
    return workspaceId && (this.intent.workspaceId() === workspaceId || this.kanban.firstTicket()) ? workspaceId : null;
  });
  private readonly firstWorker = computed(() => {
    const execution = this.kanban.firstTicketTask()?.execution;
    return execution && execution.workspaceId === this.firstRunWorkspace() && execution.board === this.kanban.firstTicket()?.board
      ? execution.worker : undefined;
  });
  protected readonly canSetUpFirstWorker = computed(() => !this.firstWorker());
  protected readonly firstResult = computed(() => {
    const task = this.kanban.firstTicketTask();
    const worker = this.firstWorker();
    if (!task || !worker?.runId ||
        !["done", "archived"].includes(task.status) || !["done", "archived"].includes(worker.stage) || worker.retention === "unverified") return;
    const latest = worker.verification.filter(({ runId }) => runId === worker.runId)
      .reduce<(typeof worker.verification)[number] | undefined>((prior, entry) => !prior || entry.attempt > prior.attempt ? entry : prior, undefined);
    if (latest?.status === "complete" && latest.sourceIdentity) return { nativeId: task.nativeId, runId: worker.runId };
  });
  protected readonly firstTicketNextStep = computed(() => {
    const worker = this.firstWorker();
    if (!worker) return "Open the saved ticket to prepare the worker's request.";
    if (worker.retention === "unverified") return "Open the original ticket to check its retained worker state.";
    if (worker.retryRunId) return "Open the original ticket to retry verification for its saved run.";
    if (worker.stage === "running" || worker.stage === "ready" || worker.stage === "todo") {
      return "The worker has the approved ticket. Refresh after it finishes to check verification.";
    }
    if (worker.stage === "done") return "The worker has finished. Refresh this board to check verification.";
    if (["denied", "expired", "invalidated", "refused"].includes(worker.stage)) return "Open the original ticket to review the previous decision and available next actions.";
    if (worker.runId) return "Open the original ticket to check the worker's latest result.";
    return "Review the prepared request in Activity, then return here for the worker's result.";
  });

  protected openFirstTicket(verified = false): void {
    const ticket = verified ? this.firstResult() : this.kanban.firstTicketTask();
    if (ticket && !this.kanban.busy() && !this.workerSetupBusy() && this.firstRunWorkspace()) this.board()?.open(ticket.nativeId);
  }

  protected closeDraft(): void {
    this.drafting.set(false);
    this.guiding.set(false);
    void this.kanban.refresh();
  }
}
