import { Component, computed, input } from "@angular/core";
import type { OperationObservation } from "../../../app/native/desktop-bridge.service";
import type { OperationStatus } from "./models/operation-card.model";
import { OperationStatusAtom } from "./operation-status-atom.component";

const states = {
  start: { label: "Started", severity: "information" },
  progress: { label: "In progress", severity: "information" },
  success: { label: "Completed", severity: "success" },
  warning: { label: "Needs attention", severity: "warning" },
  failure: { label: "Failed", severity: "error" },
  decision: { label: "Decision recorded", severity: "information" },
  recovery: { label: "Retry started", severity: "information" },
} satisfies Record<OperationObservation["kind"], OperationStatus>;

const stages = {
  preparation: "Preparation",
  discovery: "Discovery",
  ticket_intake: "Ticket intake",
  approval: "Approval",
  dispatch: "Dispatch",
  background_work: "Background work",
  verification: "Verification",
};

const reasons = {
  unavailable: "The service was unavailable.",
  timeout: "The operation timed out.",
  invalid_input: "The submitted input was invalid.",
  access_denied: "Permission was denied.",
  cancelled: "The operation was cancelled.",
  conflict: "The operation conflicted with current state.",
};

const nextActions = {
  wait: "Wait for the next update.",
  inspect: "Inspect the operation details.",
  retry: "Retry from the original view.",
  approve: "Review the request in Activity.",
  none: undefined,
};

@Component({
  selector: "praxis-operation-observation",
  imports: [OperationStatusAtom],
  templateUrl: "./operation-observation-molecule.component.html",
  styleUrl: "./operation-observation-molecule.component.css",
})
export class OperationObservationMolecule {
  readonly observation = input.required<OperationObservation>();
  protected readonly title = computed(() => {
    const { operationId, stage } = this.observation();
    if (operationId.startsWith("operation_manager_skills_")) return "Manager skills";
    if (operationId.startsWith("operation_preparation_preference_")) return "Preparation preferences";
    if (operationId.startsWith("operation_storage_review_")) return "Workspace storage observation";
    return stages[stage];
  });
  protected readonly status = computed<OperationStatus>(() => {
    const { kind, nextAction, details, operationId } = this.observation();
    return {
      ...states[kind],
      detail: details?.reason ? reasons[details.reason] : undefined,
      nextAction: operationId.startsWith("operation_storage_review_") && nextAction === "approve"
        ? "Review the observation in Workspace Settings." : nextActions[nextAction],
    };
  });
}
