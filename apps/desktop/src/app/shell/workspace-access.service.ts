import { computed, effect, inject, Injectable, signal } from "@angular/core";
import { toObservable } from "@angular/core/rxjs-interop";
import { filter, map, take } from "rxjs";
import { SetupActivity } from "../features/setup";
import { HostLaunchService } from "../native/host-launch.service";

@Injectable({ providedIn: "root" })
export class WorkspaceAccessService {
  private readonly host = inject(HostLaunchService);
  private readonly setup = inject(SetupActivity);
  private readonly phase = signal<"starting" | "setup" | "enrollment" | "workspace">("starting");
  private readonly phases = toObservable(this.phase);
  readonly open = computed(() => this.phase() === "workspace" && this.host.managerConnection() === "connected");
  readonly enrolling = computed(() => this.phase() === "enrollment");

  constructor() {
    effect(() => {
      const phase = this.phase();
      const status = this.host.managerConnection();
      if (phase === "starting") {
        if (this.setup.preparing()) this.phase.set("setup");
        else if (status === "connected") this.phase.set(this.host.workspaceEnrollmentPending() ? "enrollment" : "workspace");
        // An existing managed gateway may become ready after the local host starts.
        else if (status !== null && !this.host.deviceOperator()) this.phase.set("setup");
      } else if (phase === "workspace" && status !== "connected") {
        this.phase.set("setup");
      }
    });
  }

  canOpen() {
    return this.phase() !== "starting" ? this.open() : this.phases.pipe(
      filter((phase) => phase !== "starting"),
      take(1),
      map(() => this.open()),
    );
  }

  async enter(): Promise<boolean> {
    if (this.setup.busy() || !await this.host.refreshEnrollmentDecision()) return false;
    if (this.host.workspaceEnrollmentPending()) {
      this.phase.set("enrollment");
      return false;
    }
    this.phase.set("workspace");
    return true;
  }
}
