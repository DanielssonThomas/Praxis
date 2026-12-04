import { Component, ElementRef, afterRenderEffect, computed, inject, input, output, signal, viewChild } from "@angular/core";
import type { KanbanForecastRequest, KanbanIssue, KanbanIssueTarget, KanbanTask } from "../../../generated/desktop-ipc";
import { ButtonAtom } from "../../ui/button/button-atom.component";
import { ActivityNavigation } from "../../native/activity-navigation.service";
import { activityActionLabel, activityOperation } from "../../ui/operation-card/activity-presentation";
import { OperationStatusAtom } from "../../ui/operation-card/operation-status-atom.component";
import { nativeStatusLabel, parseIssueTarget } from "./kanban.model";

@Component({
  selector: "praxis-kanban-details",
  imports: [ButtonAtom, OperationStatusAtom],
  templateUrl: "./kanban-details-molecule.component.html",
  styleUrl: "./kanban-details-molecule.component.css",
})
export class KanbanDetailsMolecule {
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>("dialog");
  readonly task = input.required<KanbanTask | null>();
  private readonly activity = inject(ActivityNavigation);
  protected readonly actionLabel = activityActionLabel;
  protected readonly operationStatus = activityOperation;
  protected readonly taskRequests = computed(() => {
    const task = this.task();
    return task
      ? this.activity.cards().filter(({ action, ticket }) => ticket?.nativeId === task.nativeId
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
