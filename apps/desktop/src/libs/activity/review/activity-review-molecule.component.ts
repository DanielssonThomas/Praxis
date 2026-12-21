import { afterRenderEffect, Component, computed, ElementRef, input, output, viewChild } from "@angular/core";
import type { ActivityCard, OperatorDecision } from "../../../app/native/desktop-bridge.service";
import { ButtonAtom } from "../../ui/button";
import {
  OperationStatusAtom,
  type OperationStatus,
  activityActionLabel,
  activityOperation,
} from "../../ui/operation-card";
import type { ActivityReview } from "../models/activity-review.model";

@Component({
  selector: "praxis-activity-review",
  imports: [ButtonAtom, OperationStatusAtom],
  templateUrl: "./activity-review-molecule.component.html",
  styleUrl: "./activity-review-molecule.component.css",
})
export class ActivityReviewMolecule {
  readonly reviewed = input.required<ActivityReview>();
  readonly latest = input<ActivityCard>();
  readonly enabled = input.required<boolean>();
  readonly notice = input.required<string>();
  readonly status = input.required<string>();
  readonly dismissed = output<void>();
  readonly decided = output<OperatorDecision>();

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>("dialog");
  private readonly closeButton = viewChild.required("closeButton", { read: ElementRef<HTMLButtonElement> });

  protected readonly title = computed(() => {
    const reviewed = this.reviewed();
    const latest = this.latest();
    if (reviewed.action.kind !== "task.delegate") return activityActionLabel(reviewed.action.kind, reviewed);
    const same = latest?.requestId === reviewed.requestId && latest?.actorId === reviewed.actorId &&
      latest?.action.kind === reviewed.action.kind && latest.action.target.id === reviewed.action.target.id &&
      latest.delegationRuntime === reviewed.delegationRuntime && JSON.stringify(latest.scope) === JSON.stringify(reviewed.scope);
    return activityActionLabel(reviewed.action.kind, same ? reviewed : { ...reviewed, delegationRuntime: undefined });
  });
  protected readonly operation = computed<OperationStatus>(() => {
    const card = this.latest();
    return card ? activityOperation(card) : { label: "Request unavailable", severity: "warning" };
  });
  protected readonly expiry = computed(() => new Date(this.reviewed().phase.expiresAt).toLocaleString(undefined, {
    dateStyle: "medium", timeStyle: "long",
  }));
  protected readonly spend = computed(() => {
    const estimate = this.latest()?.ticket?.estimate;
    if (!estimate || estimate.low === null || estimate.high === null) return "Unknown price";
    const amount = new Intl.NumberFormat(undefined, { style: "currency", currency: estimate.currency, maximumFractionDigits: 4 });
    const range = estimate.low === estimate.high ? amount.format(estimate.low)
      : `${amount.format(estimate.low)}–${amount.format(estimate.high)}`;
    return `${range} · Forecast revision ${estimate.revision}`;
  });

  constructor() {
    afterRenderEffect(() => {
      // A fresh review can arrive before Angular removes the previously closed dialog.
      this.reviewed();
      const dialog = this.dialog().nativeElement;
      if (dialog.open) return;
      dialog.showModal();
      this.closeButton().nativeElement.focus();
    });
  }

  protected close(event?: Event): void {
    event?.preventDefault();
    this.dialog().nativeElement.close();
    this.dismissed.emit();
  }
}
