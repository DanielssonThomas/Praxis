import { Component, computed, ElementRef, input, output, viewChild } from "@angular/core";
import type { ActivityCard } from "../../../app/native/desktop-bridge.service";
import { ButtonAtom } from "../../ui/button";
import { OperationStatusAtom, activityActionLabel, activityOperation } from "../../ui/operation-card";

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

  protected readonly title = computed(() => activityActionLabel(this.card().action.kind, this.card()));
  protected readonly operation = computed(() => activityOperation(this.card()));
  private readonly reviewButton = viewChild.required("reviewButton", { read: ElementRef<HTMLButtonElement> });

  protected startReview(): void {
    this.reviewRequested.emit(this.reviewButton().nativeElement);
  }
}
