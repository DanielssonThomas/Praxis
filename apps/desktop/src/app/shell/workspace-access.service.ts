import { computed, effect, inject, Injectable, signal } from "@angular/core";
import { toObservable } from "@angular/core/rxjs-interop";
import { filter, map, take } from "rxjs";
import { HostLaunchService } from "../native/host-launch.service";

@Injectable({ providedIn: "root" })
export class WorkspaceAccessService {
  private readonly host = inject(HostLaunchService);
  private readonly phase = signal<"starting" | "setup" | "workspace">("starting");
  private readonly phases = toObservable(this.phase);
  readonly open = computed(() => this.phase() === "workspace" && this.host.managerConnection() === "connected");

  constructor() {
    effect(() => {
      const phase = this.phase();
      const status = this.host.managerConnection();
      if (phase === "starting" && status !== null) {
        this.phase.set(status === "connected" ? "workspace" : "setup");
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

  enter(): boolean {
    if (this.host.managerConnection() !== "connected") return false;
    this.phase.set("workspace");
    return true;
  }
}
