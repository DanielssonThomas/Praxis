import { Component, input } from "@angular/core";
import type { OperationStatus } from "./models/operation-card.model";

const indicators = {
  information: { mark: "i", name: "Information" },
  success: { mark: "✓", name: "Success" },
  warning: { mark: "!", name: "Warning" },
  error: { mark: "×", name: "Error" },
};

@Component({
  selector: "praxis-operation-status",
  templateUrl: "./operation-status-atom.component.html",
  styleUrl: "./operation-status-atom.component.css",
})
export class OperationStatusAtom {
  readonly value = input.required<OperationStatus>();
  protected readonly indicators = indicators;
}
