import { computed, effect, inject, Injectable, signal, untracked } from "@angular/core";
import type { EffectCleanupRegisterFn } from "@angular/core";
import { toObservable } from "@angular/core/rxjs-interop";
import { filter, map, take } from "rxjs";
import { SetupActivity } from "../setup";
import { DispatcherTransferHold } from "../../app/native/dispatcher-transfer-hold.service";
import { HostLaunchService } from "../../app/native/host-launch.service";
import { WorkspaceOperatorService } from "../../app/native/workspace-operator.service";
import { ShellNavigationService } from "./shell-navigation.service";

const WORKSPACE_RECHECK_MS = 1_000;

@Injectable({ providedIn: "root" })
export class WorkspaceAccessService {
  private readonly host = inject(HostLaunchService);
  private readonly setup = inject(SetupActivity);
  private readonly dispatcherTransfer = inject(DispatcherTransferHold);
  private readonly operator = inject(WorkspaceOperatorService);
  private readonly navigation = inject(ShellNavigationService);
  private readonly phase = signal<"starting" | "setup" | "enrollment" | "workspace" | "reconnecting">("starting");
  private readonly phases = toObservable(this.phase);
  private verifiedWorkspace?: string;
  private readonly canRetainRoute = computed(() => !["setup", "health"].includes(this.navigation.view().id) &&
    (this.host.canRetry() || (this.host.status() === null && this.host.deviceOperator())) && !this.host.workspaceEnrollmentPending());
  readonly starting = computed(() => this.phase() === "starting");
  readonly waitingForHostRetry = computed(() => this.starting() && this.host.canRetry() && !this.host.retrying());
  readonly open = computed(() => this.phase() === "workspace" && this.host.managerConnection() === "connected"
    && !this.host.workspaceEnrollmentPending());
  readonly retainingDispatcher = computed(() => this.phase() === "workspace" && this.navigation.view().id === "manager" &&
    this.host.managerConnection() === "unavailable" && !this.host.workspaceEnrollmentPending() && this.dispatcherTransfer.active());
  readonly enrolling = computed(() => this.phase() === "enrollment");
  readonly reconnecting = computed(() => this.phase() === "reconnecting" && this.canRetainRoute());

  constructor() {
    effect(onCleanup => {
      const phase = this.phase();
      const status = this.host.managerConnection();
      if (phase === "starting") {
        if (this.setup.preparing()) this.phase.set("setup");
        else if (status === "connected") this.phase.set(this.host.workspaceEnrollmentPending() ? "enrollment" : "workspace");
        // An existing managed gateway may become ready after the local host starts.
        else if (!this.host.native || (status !== null && this.host.status() === null && !this.host.deviceOperator())) this.phase.set("setup");
        return;
      }
      if ((phase === "workspace" || phase === "reconnecting") && status === "connected"
          && this.host.workspaceEnrollmentPending()) {
        this.operator.rememberOverviewWorkspace();
        this.verifiedWorkspace = undefined;
        this.phase.set("enrollment");
        return;
      }

      // Observe verified access before consulting the nonreactive scope.
      const overview = this.navigation.view().id === "overview";
      const authorized = !overview ||
        (this.operator.overviewAuthorizationVerified() && this.operator.isManaged("overview"));
      const retain = this.canRetainRoute() && authorized;
      if (!overview || !retain) this.operator.rememberOverviewWorkspace();
      if (phase === "workspace" && status !== "connected") {
        if (this.retainingDispatcher()) return;
        if (status === "unavailable" && retain && this.verifiedWorkspace) this.phase.set("reconnecting");
        else this.returnToSetup();
        return;
      }

      if (phase === "workspace") {
        if (!retain) {
          this.verifiedWorkspace = undefined;
          return;
        }
        this.verifyWorkspace(onCleanup, () => this.open() && this.canRetainRoute(), workspace => {
          this.verifiedWorkspace = workspace;
          if (overview) this.operator.rememberOverviewWorkspace(workspace);
        });
      } else if (phase === "reconnecting") {
        if (!retain || status === "unconfigured") {
          this.returnToSetup();
          return;
        }
        if (status !== "connected") return;
        const previous = this.verifiedWorkspace;
        this.verifyWorkspace(onCleanup, () => this.reconnecting() && this.host.managerConnection() === "connected", workspace => {
          if (previous && workspace === previous) this.phase.set("workspace");
          else this.returnToSetup();
        });
      }
    });
  }

  private returnToSetup(): void {
    this.operator.rememberOverviewWorkspace();
    this.verifiedWorkspace = undefined;
    this.phase.set("setup");
  }

  private verifyWorkspace(
    onCleanup: EffectCleanupRegisterFn,
    eligible: () => boolean,
    settled: (workspace?: string) => void,
  ): void {
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (!active || !eligible()) return;
      const result = await this.operator.observeSelectedWorkspace();
      if (!active || !eligible()) return;
      if (result.kind === "unavailable") retry = setTimeout(() => { void check(); }, WORKSPACE_RECHECK_MS);
      else settled(result.kind === "verified" ? result.selected?.id : undefined);
    };
    onCleanup(() => { active = false; clearTimeout(retry); });
    void untracked(check);
  }

  showSetup(): void {
    if (this.starting()) this.returnToSetup();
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
