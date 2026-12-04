import { afterRenderEffect, Component, computed, ElementRef, input, output, viewChild } from "@angular/core";
import type { SetupProgress } from "../../../native/desktop-bridge.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { OperationStatusAtom } from "../../../ui/operation-card/operation-status-atom.component";
import type { OperationStatus } from "../../../ui/operation-card/operation-card.model";
import type { SetupOperation } from "./setup-operation.model";

@Component({
  selector: "praxis-setup-operation",
  imports: [ButtonAtom, OperationStatusAtom],
  templateUrl: "./setup-operation-molecule.component.html",
  styleUrl: "./setup-operation-molecule.component.css",
})
export class SetupOperationMolecule {
  readonly operation = input.required<SetupOperation>();
  readonly importNeedsRetry = input(false);
  readonly dismissed = output<void>();
  readonly workspaceRequested = output<void>();

  private readonly dialog = viewChild<ElementRef<HTMLDialogElement>>("dialog");
  private readonly action = viewChild<ElementRef<HTMLButtonElement>>("action");
  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>("heading");

  protected readonly progressLabels: Record<SetupProgress, string> = {
    checkingRequirements: "Checking local requirements…",
    checkingProvider: "Checking the selected model provider…",
    checkingHermes: "Checking the Hermes installation…",
    downloadingHermes: "Downloading Hermes Agent…",
    downloadingPython: "Downloading Python and its installation tools…",
    installingDependencies: "Installing Python dependencies…",
    verifyingHermes: "Verifying the downloaded Hermes runtime…",
    preparingManager: "Preparing the Manager profile…",
    preparingWorker: "Preparing the Worker profile…",
    verifyingProfiles: "Testing the Manager and worker connections…",
    savingLocalAccess: "Saving local access and settings…",
    preparingSignIn: "Preparing ChatGPT sign-in…",
    connecting: "Connecting to the Hermes Manager…",
  };

  protected readonly status = computed<OperationStatus>(() => {
    const operation = this.operation();
    switch (operation.kind) {
      case "working":
        return { label: this.progressLabels[operation.stage], severity: "information" };
      case "error":
        return { label: "Setup failed", severity: "error", nextAction: "Return to Setup to review the next step." };
      case "complete":
        return { label: "Manager and worker connected", severity: "success" };
    }
  });

  constructor() {
    afterRenderEffect(() => {
      const dialog = this.dialog()?.nativeElement;
      if (!dialog) {
        this.heading()?.nativeElement.focus();
      } else if (!dialog.open) {
        dialog.showModal();
        this.action()?.nativeElement.focus();
      }
    });
  }

  protected dismiss(event?: Event): void {
    event?.preventDefault();
    this.dialog()?.nativeElement.close();
    this.dismissed.emit();
  }
}
