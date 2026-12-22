import { afterNextRender, Component, computed, inject, Injector, input, output } from "@angular/core";
import type { OverviewPane } from "../../../app/native/desktop-bridge.service";
import { ButtonAtom } from "../../ui/button";
import { SessionControlMolecule } from "../control/session-control-molecule.component";

@Component({
  selector: "praxis-overview-worker",
  imports: [ButtonAtom, SessionControlMolecule],
  templateUrl: "./overview-worker-organism.component.html",
  styleUrl: "./overview-worker-organism.component.css",
  host: { "[attr.data-expanded]": "expanded()" },
})
export class OverviewWorkerOrganism {
  readonly pane = input.required<OverviewPane>();
  readonly expanded = input.required<boolean>();
  readonly sessionReference = input<string>();
  readonly toggled = output<string>();
  readonly saving = input(false);
  readonly preferenceChanged = output<NonNullable<OverviewPane["preference"]>>();
  readonly replacementOpened = output<NonNullable<OverviewPane["replacement"]>>();

  private readonly injector = inject(Injector);

  protected readonly sessionName = computed(() => this.pane().sessionName ?? this.pane().task.title);
  protected readonly sessionLabel = computed(() => {
    const reference = this.sessionReference();
    return reference ? this.sessionName() + ", " + reference : this.sessionName();
  });
  protected readonly status = computed(() => {
    const runtime = this.pane().runtime;
    return runtime.availability === "available" ? runtime.snapshot.status : "unavailable";
  });
  protected readonly statusLabel = computed(() => {
    const verification = this.pane().worktree?.verification;
    if (this.status() === "completed" && verification) {
      return "Completed · " + this.verificationLabels[verification.status];
    }
    const status = this.status().replaceAll("_", " ");
    return status.charAt(0).toUpperCase() + status.slice(1);
  });
  protected readonly verificationLabels = {
    verifying: "verifying", complete: "verified", review_required: "verification needs review", interrupted: "verification interrupted",
  } as const;
  protected readonly terminal = computed(() => {
    const runtime = this.pane().runtime;
    if (runtime.availability === "unavailable") {
      return { text: runtime.reason, truncated: false, hasOutput: false };
    }
    const output = runtime.snapshot.output;
    if (output.availability === "unavailable") {
      return { text: output.reason, truncated: false, hasOutput: false };
    }
    return {
      text: output.text || "No session output available yet.",
      truncated: output.truncated,
      hasOutput: Boolean(output.text),
    };
  });
  protected readonly usage = computed(() => {
    const runtime = this.pane().runtime;
    return runtime.availability === "available"
      ? runtime.usage
      : { metering: "unknown", reason: "Usage unavailable." } as const;
  });
  protected readonly preparation = { preparing: "Preparing checkout", ready: "Checkout prepared", interrupted: "Preparation interrupted" } as const;
  protected readonly phaseLabels = {
    downloads: "Dependency downloads", install: "Worker install", lifecycle: "Lifecycle and generated work",
    browser: "Browser prerequisites", verification: "Application verification",
  } as const;
  protected readonly phaseStatus = {
    running: "Running", completed: "Completed", unavailable: "Measurement unavailable", failed: "Failed",
    skipped: "Skipped", waiting: "Waiting for worker application",
  } as const;
  protected readonly retention = {
    active: "Reserved for this worker",
    review: "Retained for review or native closure",
    unpublished: "Retained with unpublished commits",
    modified: "Retained with modified, untracked, or ignored files",
    unverified: "Retained while ownership or cleanup is unverified",
    removing: "Removing verified checkout",
    removed: "Checkout removed",
  } as const;

  protected toggle(event: MouseEvent): void {
    const disclosure = event.currentTarget as HTMLButtonElement;
    this.toggled.emit(this.pane().session.id);
    // Expanding the pane can move the focused disclosure outside the workspace.
    afterNextRender(() => {
      if (disclosure === disclosure.ownerDocument.activeElement) {
        disclosure.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }, { injector: this.injector });
  }
}
