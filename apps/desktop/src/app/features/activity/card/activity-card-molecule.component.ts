import { Component, computed, ElementRef, input, output, viewChild } from "@angular/core";
import type { ActivityCard } from "../../../native/desktop-bridge.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { OperationStatusAtom } from "../../../ui/operation-card/operation-status-atom.component";
import { activityActionLabel, activityOperation } from "../../../ui/operation-card/activity-presentation";

@Component({
  selector: "praxis-activity-card",
  imports: [ButtonAtom, OperationStatusAtom],
  templateUrl: "./activity-card-molecule.component.html",
  styleUrl: "./activity-card-molecule.component.css",
})
export class ActivityCardMolecule {
  readonly card = input.required<ActivityCard>();
  readonly busy = input.required<boolean>();
  readonly inspectRequested = output<string>();
  readonly reviewRequested = output<HTMLButtonElement>();

  protected readonly title = computed(() => activityActionLabel(this.card().action.kind));
  protected readonly operation = computed(() => activityOperation(this.card()));
  private readonly reviewButton = viewChild.required("reviewButton", { read: ElementRef<HTMLButtonElement> });

  protected startReview(): void {
    this.reviewRequested.emit(this.reviewButton().nativeElement);
  }
}
