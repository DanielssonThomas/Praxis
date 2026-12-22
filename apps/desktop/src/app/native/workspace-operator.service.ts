import { computed, effect, inject, Injectable, signal, untracked } from "@angular/core";
import { HostLaunchService } from "./host-launch.service";
import { DesktopBridge } from "./desktop-bridge.service";
import type { ScopeAccess, SelectedWorkspace, WorkspaceScope } from "./models/workspace-operator.model";

@Injectable({ providedIn: "root" })
export class WorkspaceOperatorService {
  private readonly host = inject(HostLaunchService);
  private readonly desktop = inject(DesktopBridge);
  private readonly scopes = new Map<WorkspaceScope, ScopeAccess>();
  private readonly overviewAuthorization = signal(false);
  private overviewWorkspace?: { id: string };
  private workspaceCredentialAttempt = 0;
  readonly workspaceAccessRevision = signal(0);
  readonly managedReady = computed(() => this.host.deviceOperator() && this.host.managerConnection() === "connected");
  readonly overviewAuthorizationVerified = this.overviewAuthorization.asReadonly();

  connect(
    scope: WorkspaceScope,
    operations: { read(): void; unlock(): void; disconnect(hostFailed: boolean): void },
    active: () => boolean = () => true,
  ): void {
    effect(() => {
      const ready = this.host.status() === null;
      const failed = this.host.canRetry();
      const managed = this.managedReady();
      const opened = active();
      untracked(() => {
        const access = this.scopes.get(scope);
        if (failed || (access === "managed" && !managed)) operations.disconnect(failed);
        else if (opened && ready && access !== "locked") {
          // Opening a lock review may inspect existing access, never acquire a new session.
          const lock = scope === "kanban" ? "kanban_lock" : `lock_${scope}`;
          if (managed && access !== "manual" && this.desktop.review.selection()?.action !== lock) operations.unlock();
          else operations.read();
        }
      });
    });
  }

  canRead(scope: WorkspaceScope): boolean {
    const access = this.scopes.get(scope);
    return this.host.status() === null && access !== "locked" && (access !== "managed" || this.managedReady());
  }

  // Bind a page request to this visit and this verified selection. A subsequent
  // visit to a workspace with the same id must not inherit the previous request.
  rememberOverviewWorkspace(id?: string): void {
    if (!id) this.overviewWorkspace = undefined;
    else if (this.overviewWorkspace?.id !== id) this.overviewWorkspace = { id };
  }

  captureOverviewWorkspace(): (() => Promise<boolean>) | undefined {
    const selection = this.overviewWorkspace;
    const revision = this.workspaceAccessRevision();
    const current = () => selection === this.overviewWorkspace && revision === this.workspaceAccessRevision()
      && this.overviewAuthorizationVerified() && this.isManaged("overview") && this.canRead("overview")
      && !this.host.workspaceEnrollmentPending() && this.canRead("workspaces");
    if (!selection || !current()) return;
    return async () => {
      if (!current()) return false;
      const result = await this.observeSelectedWorkspace(false);
      return current() && result.kind === "verified" && result.selected?.id === selection.id;
    };
  }

  async readSelectedWorkspace() {
    const result = await this.observeSelectedWorkspace();
    if (result.kind === "verified") return result.selected;
  }

  async observeSelectedWorkspace(allowUnlock = true): Promise<SelectedWorkspace> {
    const scope = "workspaces";
    if (!this.canRead(scope)) return { kind: "denied" };
    const attempt = this.workspaceCredentialAttempt;
    try {
      let registry = await this.desktop.readWorkspaceRegistry();
      if (attempt !== this.workspaceCredentialAttempt || !this.canRead(scope)) return { kind: "denied" };
      if (allowUnlock && registry.status === "error" && registry.error.code === "locked" &&
          this.managedReady() && this.scopes.get(scope) !== "manual") {
        this.beginUnlock(scope, "");
        registry = await this.desktop.unlockWorkspaceRegistry("");
        if (attempt !== this.workspaceCredentialAttempt || !this.canRead(scope)) return { kind: "denied" };
        if (registry.status === "ok" && !this.acceptUnlock(scope, "")) return { kind: "denied" };
      }
      if (registry.status === "ok") return { kind: "verified", selected: registry.data.selected };
      return { kind: registry.error.code === "unavailable" || registry.error.code === "busy" ? "unavailable" : "denied" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  beginUnlock(scope: WorkspaceScope, credential: string): void {
    if (scope === "workspaces" && credential !== "") {
      this.workspaceCredentialAttempt += 1;
      this.workspaceAccessRevision.update(value => value + 1);
    }
    // Keep reads from adopting a pending native device session if verification is lost.
    if (credential === "" && !this.scopes.has(scope)) this.scopes.set(scope, "managed");
  }

  acceptUnlock(scope: WorkspaceScope, credential: string): boolean {
    if (this.host.status() !== null || (credential === "" && !this.managedReady())) return false;
    if (credential === "" && this.scopes.get(scope) === "manual") return false;
    this.scopes.set(scope, credential === "" ? "managed" : "manual");
    return true;
  }

  lock(scope: WorkspaceScope): void {
    this.scopes.set(scope, "locked");
    if (scope === "workspaces") this.workspaceAccessRevision.update(value => value + 1);
    if (scope === "overview") this.recordOverviewAuthorization(false);
  }

  recordOverviewAuthorization(accepted: boolean): void {
    this.overviewAuthorization.set(accepted && this.isManaged("overview"));
    if (!this.overviewAuthorization()) this.rememberOverviewWorkspace();
  }

  isLocked(scope: WorkspaceScope): boolean {
    return this.scopes.get(scope) === "locked";
  }

  isManaged(scope: WorkspaceScope): boolean {
    return this.scopes.get(scope) === "managed";
  }
}
