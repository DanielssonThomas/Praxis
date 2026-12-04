import { Component, ElementRef, afterRenderEffect, inject, input, output, signal, viewChild } from "@angular/core";
import { RouterLink } from "@angular/router";
import type { KanbanForecastRequest, KanbanIssue, KanbanIssueTarget, KanbanTask } from "../../../generated/desktop-ipc";
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { nativeStatusLabel, parseIssueTarget } from "./kanban.model";
import { KanbanService } from "./kanban.service";

@Component({
  selector: "praxis-kanban-details",
  imports: [ButtonAtom, RouterLink],
  templateUrl: "./kanban-details-molecule.component.html",
  styleUrl: "./kanban-details-molecule.component.css",
})
export class KanbanDetailsMolecule {
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>("dialog");
  private readonly kanban = inject(KanbanService);
  readonly task = input.required<KanbanTask | null>();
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
  private forecastRequest?: { key: string; id: string };
  readonly openIssue = output<KanbanIssueTarget>();
  readonly invalidIssue = output<string>();
  protected readonly nativeStatusLabel = nativeStatusLabel;

  constructor() {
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
    this.preview.set(null);
    this.dialog().nativeElement.close();
  }

  protected async openPreview(task: KanbanTask, runId: string, attempt: number): Promise<void> {
    const execution = task.execution;
    if (!execution) return;
    this.preview.set(null);
    const { workspaceId, board } = execution;
    const image = await this.kanban.ticketExecution({ kind: "preview", workspaceId, board, nativeId: task.nativeId, runId, attempt });
    const current = this.task();
    if (image && current?.nativeId === task.nativeId && current.execution?.workspaceId === workspaceId &&
        current.execution.board === board) this.preview.set({ image, run: runId, attempt });
  }

  protected retry(task: KanbanTask, runId: string): void {
    const execution = task.execution;
    if (execution) void this.kanban.ticketExecution({
      kind: "retry", workspaceId: execution.workspaceId, board: execution.board, nativeId: task.nativeId, runId,
    });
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
