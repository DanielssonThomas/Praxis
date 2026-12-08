import { Component, DestroyRef, ElementRef, afterRenderEffect, computed, effect, inject, input, output, signal, untracked, viewChild } from "@angular/core";
import { RouterLink } from "@angular/router";
import type { KanbanExecutionRequest, KanbanForecastRequest, KanbanIssue, KanbanIssueTarget, KanbanTask } from "../../../generated/desktop-ipc";
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { ActivityNavigation } from "../../native/activity-navigation.service";
import { activityActionLabel, activityOperation } from "../../ui/operation-card/activity-presentation";
import { OperationStatusAtom } from "../../ui/operation-card/operation-status-atom.component";
import { nativeStatusLabel, parseIssueTarget } from "./kanban.model";
import { KanbanService } from "./kanban.service";

@Component({
  selector: "praxis-kanban-details",
  imports: [ButtonAtom, OperationStatusAtom, RouterLink],
  templateUrl: "./kanban-details-molecule.component.html",
  styleUrl: "./kanban-details-molecule.component.css",
})
export class KanbanDetailsMolecule {
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>("dialog");
  private readonly kanban = inject(KanbanService);
  private readonly lifetime = inject(DestroyRef);
  readonly task = input.required<KanbanTask | null>();
  private readonly activity = inject(ActivityNavigation);
  protected readonly actionLabel = activityActionLabel;
  protected readonly operationStatus = activityOperation;
  protected readonly taskRequests = computed(() => {
    const task = this.task();
    return task
      ? this.activity.cards().filter(({ action, ticket, heldTicket }) => (ticket?.nativeId ?? heldTicket?.nativeId) === task.nativeId
        || (action.target.kind === "task" && action.target.id === task.task.id))
      : [];
  });
  readonly canLink = input.required<boolean>();
  readonly busy = input.required<boolean>();
  readonly status = input.required<string>();
  readonly providerMessage = input.required<string>();
  readonly closed = output<void>();
  readonly refreshRequested = output<void>();
  readonly linkIssue = output<KanbanIssueTarget>();
  readonly saveForecast = output<KanbanForecastRequest>();
  protected readonly forecastUnits = [
    { name: "activeMinutes", label: "Active time (minutes)", step: "any", required: true },
    { name: "elapsedMinutes", label: "Elapsed time (minutes)", step: "any", required: true },
    { name: "inputTokens", label: "Input tokens", step: "1", required: false },
    { name: "outputTokens", label: "Output tokens", step: "1", required: false },
  ] as const;
  protected readonly forecastError = signal<string | null>(null);
  protected readonly preview = signal<{ run: string; attempt: number; image: string } | null>(null);
  protected readonly interactivePreview = signal<Extract<KanbanExecutionRequest, { kind: "close_preview" }> | null>(null);
  private forecastRequest?: { key: string; id: string };
  private reviewRequest?: { key: string; id: string };
  readonly openIssue = output<KanbanIssueTarget>();
  readonly invalidIssue = output<string>();
  protected readonly nativeStatusLabel = nativeStatusLabel;

  constructor() {
    this.lifetime.onDestroy(() => this.dismissInteractivePreview());
    effect(() => {
      const task = this.task(), active = this.interactivePreview();
      if (active && (task?.nativeId !== active.nativeId || task.execution?.workspaceId !== active.workspaceId ||
          task.execution.board !== active.board)) untracked(() => this.dismissInteractivePreview());
    });
    afterRenderEffect({ write: () => {
      const dialog = this.dialog().nativeElement;
      if (this.task()) {
        if (!dialog.open) {
          this.forecastError.set(null);
          this.preview.set(null);
          dialog.showModal();
        }
      } else if (dialog.open) {
        dialog.close();
      }
    } });
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  protected dialogClosed(): void {
    this.preview.set(null);
    this.dismissInteractivePreview();
    this.closed.emit();
  }

  private dismissInteractivePreview(): void {
    const preview = this.interactivePreview();
    if (!preview) return;
    this.interactivePreview.set(null);
    void this.kanban.dismissInteractivePreview(preview);
  }

  protected async openPreview(task: KanbanTask, runId: string, attempt: number): Promise<void> {
    const execution = task.execution;
    if (!execution) return;
    this.preview.set(null);
    const { workspaceId, board } = execution;
    const receipt = await this.kanban.ticketExecution({ kind: "preview", workspaceId, board, nativeId: task.nativeId, runId, attempt });
    const current = this.task();
    if (receipt?.kind === "preview" && current?.nativeId === task.nativeId && current.execution?.workspaceId === workspaceId &&
        current.execution.board === board) this.preview.set({ image: "data:image/png;base64," + receipt.pngBase64, run: runId, attempt });
  }

  protected async startInteractivePreview(task: KanbanTask, runId: string): Promise<void> {
    const execution = task.execution;
    if (!execution) return;
    const { workspaceId, board } = execution, nativeId = task.nativeId;
    const scope = { workspaceId, board, nativeId, runId };
    const receipt = await this.kanban.ticketExecution({ ...scope, kind: "open_preview" });
    if (receipt?.kind !== "open_preview") return;
    const close = { ...scope, kind: "close_preview" as const, previewId: receipt.previewId };
    const current = this.task();
    if (!this.lifetime.destroyed && this.dialog().nativeElement.open && current?.nativeId === nativeId &&
        current.execution?.workspaceId === workspaceId && current.execution.board === board) this.interactivePreview.set(close);
    else await this.kanban.dismissInteractivePreview(close);
  }

  protected async stopInteractivePreview(): Promise<void> {
    const close = this.interactivePreview();
    if (close && (await this.kanban.ticketExecution(close))?.kind === "close_preview") this.interactivePreview.set(null);
  }

  protected retry(task: KanbanTask, runId: string): void {
    const execution = task.execution;
    if (execution) void this.kanban.ticketExecution({
      kind: "retry", workspaceId: execution.workspaceId, board: execution.board, nativeId: task.nativeId, runId,
    });
  }

  protected async requestReview(task: KanbanTask, runId: string,
    operation: { kind: "archive" | "stop" } | { kind: "message"; message: string } |
      { kind: "release_merged"; mergeCommit: string; destinationRef: string }): Promise<boolean> {
    const execution = task.execution;
    if (!execution) return false;
    const scope = { ...operation, workspaceId: execution.workspaceId, board: execution.board, nativeId: task.nativeId, runId };
    const key = JSON.stringify(scope);
    if (this.reviewRequest?.key !== key) this.reviewRequest = { key, id: crypto.randomUUID() };
    if ((await this.kanban.ticketExecution({ ...scope, submissionId: this.reviewRequest.id }))?.kind === operation.kind) {
      this.reviewRequest = undefined;
      return true;
    }
    return false;
  }

  protected async releaseMergedCheckout(event: SubmitEvent, task: KanbanTask, runId: string): Promise<void> {
    event.preventDefault();
    if (this.busy() || !(event.target instanceof HTMLFormElement) || !event.target.reportValidity()) return;
    const form = event.target;
    const data = new FormData(form);
    const mergeCommit = data.get("mergeCommit");
    const destinationRef = data.get("destinationRef");
    if (data.has("confirmed") && typeof mergeCommit === "string" && typeof destinationRef === "string" &&
        await this.requestReview(task, runId, { kind: "release_merged", mergeCommit: mergeCommit.trim(),
          destinationRef: destinationRef.trim() })) form.reset();
  }

  protected async requestMessage(event: SubmitEvent, task: KanbanTask, runId: string, input: HTMLTextAreaElement): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const message = input.value.trim();
    if (!message || Array.from(message).length > 1000) {
      input.setCustomValidity("Enter a message of 1 to 1000 characters.");
      input.reportValidity();
      return;
    }
    if (await this.requestReview(task, runId, { kind: "message", message })) input.value = "";
  }

  protected openRequest(requestId: string): void {
    this.close();
    this.activity.open("request", requestId);
  }

  protected submit(event: SubmitEvent, task: KanbanTask, input: HTMLInputElement): void {
    event.preventDefault();
    if (this.busy() || !this.canLink()) return;
    const target = parseIssueTarget(task.nativeId, input.value);
    if (target) this.linkIssue.emit(target);
    else this.invalidIssue.emit(task.nativeId);
  }

  protected submitForecast(event: SubmitEvent, task: KanbanTask): void {
    event.preventDefault();
    if (this.busy() || !task.forecastEdit || !(event.target instanceof HTMLFormElement)) return;
    const data = new FormData(event.target);
    const range = (name: string) => {
      const low = data.get(`${name}-low`), high = data.get(`${name}-high`);
      if (low === "" && high === "") return undefined;
      if (typeof low !== "string" || typeof high !== "string" || !low || !high) return null;
      return { low: Number(low), high: Number(high) };
    };
    const activeMinutes = range("activeMinutes"), elapsedMinutes = range("elapsedMinutes");
    const inputTokens = range("inputTokens"), outputTokens = range("outputTokens");
    const basis = String(data.get("forecast-basis") ?? "").trim();
    if (!activeMinutes || !elapsedMinutes || inputTokens === null || outputTokens === null || !basis) {
      this.forecastError.set("Enter both values for each supplied range and a basis for the forecast.");
      return;
    }
    this.forecastError.set(null);
    const ranges = { activeMinutes, elapsedMinutes, ...(inputTokens && { inputTokens }), ...(outputTokens && { outputTokens }) };
    const edit = { ...task.forecastEdit, cardId: task.nativeId, basis, ranges };
    const key = JSON.stringify(edit);
    if (this.forecastRequest?.key !== key) this.forecastRequest = { key, id: crypto.randomUUID() };
    this.saveForecast.emit({ ...edit, requestId: this.forecastRequest.id });
  }

  protected open(task: KanbanTask, issue: KanbanIssue): void {
    if (this.busy()) return;
    this.openIssue.emit({ nativeId: task.nativeId, repository: issue.repository, number: issue.number });
  }
}
