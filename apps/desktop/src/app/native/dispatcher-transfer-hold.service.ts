import { computed, effect, inject, Injectable, signal } from "@angular/core";
import { HostLaunchService } from "./host-launch.service";

@Injectable({ providedIn: "root" })
export class DispatcherTransferHold {
  private readonly host = inject(HostLaunchService);
  private readonly attempt = signal<{ workspaceId: string; finished: boolean } | null>(null);
  private readonly authorized = computed(() => this.host.status() === null && this.host.deviceOperator());
  readonly active = computed(() => this.authorized() && !!this.attempt());

  constructor() {
    effect(() => {
      const current = this.attempt();
      if (current && (!this.authorized() || (current.finished && this.host.managerConnection() === "connected"))) {
        this.attempt.set(null);
      }
    });
  }

  begin(workspaceId: string): void {
    if (this.authorized() && workspaceId !== "local-operator-recovery") {
      this.attempt.set({ workspaceId, finished: false });
    }
  }

  observeWorkspace(workspaceId?: string): void {
    const current = this.attempt();
    if (current && workspaceId && workspaceId !== current.workspaceId) this.attempt.set(null);
  }

  finish(workspaceId: string): void {
    const current = this.attempt();
    if (current?.workspaceId === workspaceId) this.attempt.set({ ...current, finished: true });
  }
}
