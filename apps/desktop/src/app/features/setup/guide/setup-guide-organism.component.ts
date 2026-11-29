import { Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked, viewChild } from "@angular/core";
import { takeUntilDestroyed, toObservable } from "@angular/core/rxjs-interop";
import { filter, firstValueFrom, timeout } from "rxjs";
import {
  DesktopBridge, type SetupCodexStatus, type SetupEffort, type SetupEnvironment, type SetupInventory, type SetupModelChoice,
  type SetupProgress, type SetupProviderKind, type SetupProviderPage,
} from "../../../native/desktop-bridge.service";
import { HostLaunchService } from "../../../native/host-launch.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { managerSetupFor } from "./setup-platform.model";
import { effortLabels, preferredEffort, preferredModel, setupRoles, type SetupRole } from "./setup-model-selection.model";
import { SetupOperationMolecule } from "./setup-operation-molecule.component";
import type { SetupOperation } from "./setup-operation.model";

const CONNECTION_TIMEOUT_MS = 45_000;

@Component({
  selector: "praxis-setup",
  imports: [ButtonAtom, SetupOperationMolecule],
  templateUrl: "./setup-guide-organism.component.html",
  styleUrl: "./setup-guide-organism.component.css",
})
export class SetupGuideOrganism {
  readonly workspaceEntry = input(false);
  readonly workspaceRequested = output<void>();
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly bridge = inject(DesktopBridge);
  private readonly setupTitle = viewChild<ElementRef<HTMLHeadingElement>>("setupTitle");
  private providerSelectedByUser = false;
  private readonly environment = signal<SetupEnvironment | null>(null);
  protected readonly platform = computed(() => {
    const environment = this.environment();
    return environment ? managerSetupFor(environment) : null;
  });
  protected readonly host = inject(HostLaunchService);
  private readonly managerConnection = toObservable(this.host.managerConnection);
  protected readonly inventory = signal<SetupInventory | null>(null);
  protected readonly showingAdvanced = signal(false);
  protected readonly checklist = computed(() => {
    const inventory = this.inventory();
    return inventory && !inventory.manual && !this.showingAdvanced() ? inventory : null;
  });
  protected readonly scanning = signal(false);
  protected readonly operation = signal<SetupOperation | null>(null);
  private downloadedHermes = false;
  protected readonly providerKind = signal<SetupProviderKind | null>(null);
  protected readonly providerLabels: Record<SetupProviderKind, string> = {
    existingHermes: "Detected Hermes model",
    hermesCodex: "Codex subscription (Hermes)",
    openai: "OpenAI API",
    anthropic: "Claude API",
    ollama: "Ollama",
    lmstudio: "LM Studio or compatible local server",
  };
  protected readonly providerOption = computed(() =>
    this.inventory()?.providers.find(({ kind }) => kind === this.providerKind()) ?? null);
  protected readonly installedTools = computed(() => this.inventory()?.installedTools
    .map((tool) => tool === "codex" ? "Codex CLI" : "Claude Code").join(" and ") ?? "");
  protected readonly hostedProvider = computed(() => {
    switch (this.providerKind()) {
      case "openai": return { keys: "openAiKeys", credits: "openAiCredits", name: "OpenAI", plan: "ChatGPT Pro and Business" } as const;
      case "anthropic": return { keys: "anthropicKeys", credits: "anthropicCredits", name: "Claude", plan: "Claude Max, Ultra, and Team" } as const;
      default: return null;
    }
  });
  protected readonly codexProvider = computed(() => this.providerKind() === "hermesCodex");
  protected readonly roles = setupRoles;
  protected readonly effortLabels = effortLabels;
  protected readonly roleModels = { Manager: signal(""), Worker: signal("") };
  protected readonly roleEfforts = { Manager: signal<SetupEffort | null>(null), Worker: signal<SetupEffort | null>(null) };
  private catalogSequence = 0;
  private readonly catalogModels = signal<SetupModelChoice[] | null>(null);
  protected readonly models = computed(() => this.catalogModels() ?? this.providerOption()?.models ?? []);
  protected readonly catalogLoading = signal(false);
  protected readonly catalogProblem = signal("");
  protected readonly allowHermesInstall = signal(false);
  protected readonly codexStarting = signal(false);
  protected readonly codexStatus = signal<SetupCodexStatus | null>(null);
  protected readonly codexBusy = computed(() => this.codexStarting() || this.codexStatus()?.stage === "pending");
  protected readonly codexNeedsInstall = computed(() => !this.inventory()?.hermesVersion);
  protected readonly codexOffersInstall = computed(() =>
    this.codexNeedsInstall() || (!this.inventory()?.hermesReady && this.codexStatus()?.stage === "failed"));
  private signInTimer: number | undefined;
  private signInSequence = 0;
  protected readonly apiKey = signal("");
  protected readonly revealKey = signal(false);
  protected readonly providerReady = computed(() => {
    if (this.inventory()?.provider === "ready") return true;
    const selected = this.providerOption();
    if (!selected) return false;
    return (!this.codexProvider() || selected.credentialDetected) && this.roles.every((role) =>
      this.models().some(({ id }) => id === this.roleModels[role]())) &&
      (!this.hostedProvider() || selected.credentialDetected || Boolean(this.apiKey().trim()));
  });
  protected readonly canApprove = computed(() => {
    const inventory = this.checklist();
    if (!inventory || this.operation() || this.scanning() || this.codexBusy() || this.catalogLoading() ||
      (inventory.axiomRequired && !inventory.axiomReady)) return false;
    return this.providerReady();
  });
  protected readonly operatorHelpOpen = signal(false);
  protected readonly setupStatus = signal("");
  protected readonly step = signal(0);
  protected readonly checkingConnection = signal(false);
  protected readonly profile = signal<string | null>(null);
  protected readonly profileBusy = signal(false);
  protected readonly profileStatus = signal("");
  protected readonly steps = [
    { label: "Local host", heading: "Check the local Praxis host" },
    { label: "Hermes profile", heading: "Connect a named Hermes profile" },
    { label: "Operator access", heading: "Verify the Manager connection" },
  ];

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.catalogSequence += 1;
      this.signInSequence += 1;
      window.clearTimeout(this.signInTimer);
    });
    if (this.host.native) {
      void this.bridge.setupEnvironment().then((result) => {
        if (result.status === "ok") this.environment.set(result.data);
      }).catch(() => {});
      effect(() => {
        if (this.step() === 1 && this.host.runtimeVersion() && this.profile() === null) {
          untracked(() => { void this.loadProfile(); });
        }
      });
      afterNextRender(() => { void this.scanSetup(); });
    }
  }

  protected async scanSetup(): Promise<void> {
    if (this.scanning() || this.operation()) return;
    this.scanning.set(true);
    this.setupStatus.set("");
    try {
      const result = await this.bridge.inspectSetup();
      if (result.status === "ok") {
        this.inventory.set(result.data);
        this.refreshProviderSelection(result.data);
      } else this.setupStatus.set(result.error.message);
      await this.host.refresh();
    } catch {
      this.setupStatus.set("Praxis could not check the local requirements.");
    } finally {
      this.scanning.set(false);
    }
  }

  protected async applySetup(): Promise<void> {
    if (!this.canApprove()) return;
    this.operation.set({ kind: "working", stage: "checkingRequirements" });
    this.setupStatus.set("");
    this.revealKey.set(false);
    try {
      const providerKind = this.providerKind();
      const result = await this.bridge.applySetup({
        approved: true,
        provider: providerKind && this.inventory()?.provider !== "ready" ? {
          kind: providerKind,
          managerModel: this.roleModels.Manager(),
          workerModel: this.roleModels.Worker(),
          managerEffort: this.roleEfforts.Manager(),
          workerEffort: this.roleEfforts.Worker(),
          apiKey: this.hostedProvider() ? this.apiKey().trim() || null : null,
        } : null,
      }, (stage) => this.updateProgress(stage));
      if (this.destroyRef.destroyed) return;
      if (result.status === "error") {
        this.operation.set({ kind: "error", problem: result.error.message });
        return;
      }
      this.inventory.set(result.data);
      if (result.data.provider === "ready") this.apiKey.set("");
      if (result.data.problem || !result.data.localAccessReady || !result.data.workerReady || result.data.provider !== "ready") {
        this.operation.set({ kind: "error", problem: result.data.problem ?? "Praxis could not finish setting up this device." });
        return;
      }
      await this.waitForSetupConnection();
    } catch {
      if (!this.destroyRef.destroyed) {
        this.operation.set({ kind: "error", problem: "Praxis could not finish setting up this device." });
      }
    }
  }

  private updateProgress(stage: SetupProgress): void {
    if (this.destroyRef.destroyed || this.operation()?.kind !== "working") return;
    if (stage === "verifyingHermes") this.downloadedHermes = true;
    this.operation.set({ kind: "working", stage });
  }

  private async waitForSetupConnection(): Promise<void> {
    this.updateProgress("connecting");
    void this.host.refresh();
    const connected = await firstValueFrom(this.managerConnection.pipe(
      filter((stage) => stage === "connected"),
      timeout({ first: CONNECTION_TIMEOUT_MS }),
      takeUntilDestroyed(this.destroyRef),
    ), { defaultValue: null }).catch(() => null);
    if (this.destroyRef.destroyed) return;
    this.operation.set(connected ? { kind: "complete", downloaded: this.downloadedHermes }
      : { kind: "error", problem: "Praxis could not connect to the Hermes Manager. Return to Setup and try again." });
  }

  protected dismissSetupResult(): void {
    this.operation.set(null);
    afterNextRender({ write: () => this.setupTitle()?.nativeElement.focus() }, { injector: this.injector });
  }

  protected openWorkspace(): void {
    if (this.host.managerConnection() === "connected") this.workspaceRequested.emit();
    else this.operation.set({ kind: "error", problem: "The Hermes Manager connection was lost. Return to Setup to retry." });
  }

  protected selectProvider(value: string): void {
    this.providerSelectedByUser = true;
    this.setProvider(this.inventory()?.providers.find(({ kind }) => kind === value));
  }

  private refreshProviderSelection(inventory: SetupInventory): void {
    if (inventory.manual || inventory.provider === "ready") return;
    const selected = this.providerOption();
    if (selected?.kind === "existingHermes") {
      this.syncRoleSelections();
    } else if (!selected) {
      const detected = this.providerSelectedByUser ? undefined : inventory.providers.find(
        ({ kind, credentialDetected }) => kind === "existingHermes" || credentialDetected || kind === "ollama" || kind === "lmstudio",
      );
      this.setProvider(detected);
    }
  }

  private setProvider(option: SetupInventory["providers"][number] | undefined): void {
    this.providerKind.set(option?.kind ?? null);
    this.clearCatalog();
    this.syncRoleSelections(true);
    this.apiKey.set("");
    this.revealKey.set(false);
    this.setupStatus.set("");
    this.codexStatus.set(null);
    this.allowHermesInstall.set(false);
    if (option?.credentialDetected && (this.hostedProvider() || this.codexProvider())) void this.loadModels();
  }

  protected effortsFor(role: SetupRole): SetupEffort[] {
    return this.models().find(({ id }) => id === this.roleModels[role]())?.efforts ?? [];
  }

  protected selectRoleModel(role: SetupRole, model: string): void {
    this.roleModels[role].set(model);
    const option = this.providerOption();
    const preference = role === "Manager" ? option?.managerEffort : option?.workerEffort;
    this.roleEfforts[role].set(preferredEffort(this.effortsFor(role), this.roleEfforts[role](), preference ?? null));
  }

  private syncRoleSelections(reset = false): void {
    const option = this.providerOption();
    for (const role of this.roles) {
      if (reset) this.roleEfforts[role].set(null);
      const preferred = role === "Manager" ? option?.managerModel : option?.workerModel;
      const model = preferredModel(this.models(), reset ? "" : this.roleModels[role](), preferred ?? "");
      this.selectRoleModel(role, model);
    }
  }

  private clearCatalog(): void {
    this.catalogSequence += 1;
    this.catalogModels.set(null);
    this.catalogLoading.set(false);
    this.catalogProblem.set("");
  }

  protected setApiKey(value: string): void {
    this.apiKey.set(value);
    if (!this.catalogLoading() && !this.catalogModels() && !this.catalogProblem()) return;
    this.clearCatalog();
    this.syncRoleSelections();
  }

  protected async loadModels(): Promise<void> {
    const provider = this.providerOption();
    if (!provider || this.catalogLoading() || (!provider.credentialDetected && !this.apiKey().trim())) return;
    const sequence = ++this.catalogSequence;
    this.catalogLoading.set(true);
    this.catalogProblem.set("");
    try {
      const result = await this.bridge.setupModelCatalog({ kind: provider.kind, apiKey: this.apiKey().trim() || null });
      if (sequence !== this.catalogSequence) return;
      if (result.status === "ok") {
        if (result.data.models.length && (result.data.live || !this.catalogModels())) {
          this.catalogModels.set(result.data.models);
          this.syncRoleSelections();
        }
        this.catalogProblem.set(result.data.problem ?? "");
      } else this.catalogProblem.set(result.error.message);
    } catch {
      if (sequence === this.catalogSequence) this.catalogProblem.set("Praxis could not load the model catalog.");
    } finally {
      if (sequence === this.catalogSequence) this.catalogLoading.set(false);
    }
  }

  protected async startCodexSignIn(): Promise<void> {
    if (this.codexBusy() || (this.codexNeedsInstall() && !this.allowHermesInstall())) return;
    const sequence = ++this.signInSequence;
    const installing = this.allowHermesInstall() && !this.inventory()?.hermesReady;
    this.codexStarting.set(true);
    this.codexStatus.set(null);
    if (installing) this.operation.set({ kind: "working", stage: "checkingHermes" });
    try {
      const result = await this.bridge.setupCodexSignIn({ action: "start", approved: true,
        installHermes: this.allowHermesInstall() }, (stage) => this.updateProgress(stage));
      if (sequence !== this.signInSequence) return;
      if (installing) this.operation.set(null);
      if (result.status === "ok") await this.updateSignIn(result.data, sequence);
      else this.signInFailed(result.error.message);
    } catch {
      if (sequence === this.signInSequence) this.signInFailed();
    } finally {
      if (sequence === this.signInSequence) {
        this.codexStarting.set(false);
        const status = this.codexStatus();
        if (installing && status?.stage === "failed" && status.problem) {
          this.operation.set({ kind: "error", problem: status.problem });
        }
      }
    }
  }

  private async updateSignIn(status: SetupCodexStatus, sequence: number): Promise<void> {
    this.codexStatus.set(status);
    if (status.stage === "pending") {
      this.signInTimer = window.setTimeout(() => { void this.pollSignIn(sequence); }, 1000);
    } else if (status.stage === "complete") {
      await this.scanSetup();
      if (sequence !== this.signInSequence) return;
      if (this.providerOption()?.credentialDetected) await this.loadModels();
      else this.signInFailed("Hermes hasn’t reported a saved Codex sign-in. Try again.");
    }
  }

  private async pollSignIn(sequence: number): Promise<void> {
    try {
      const result = await this.bridge.setupCodexSignIn({ action: "status" });
      if (sequence !== this.signInSequence) return;
      if (result.status === "ok") await this.updateSignIn(result.data, sequence);
      else this.signInFailed(result.error.message);
    } catch {
      if (sequence === this.signInSequence) this.signInFailed();
    }
  }

  protected async cancelCodexSignIn(): Promise<void> {
    const sequence = ++this.signInSequence;
    window.clearTimeout(this.signInTimer);
    try {
      const result = await this.bridge.setupCodexSignIn({ action: "cancel" });
      if (sequence !== this.signInSequence) return;
      if (result.status === "ok") this.codexStatus.set(null);
      else this.signInFailed(result.error.message);
    } catch {
      if (sequence === this.signInSequence) this.signInFailed();
    }
  }

  private signInFailed(problem = "Praxis could not reach the Hermes sign-in. Try again."): void {
    this.codexStatus.set({ stage: "failed", deviceCode: null, problem });
  }

  protected async openProviderPage(page: SetupProviderPage): Promise<void> {
    try {
      const result = await this.bridge.openSetupProviderPage(page);
      if (result.status === "error") this.setupStatus.set(result.error.message);
    } catch {
      this.setupStatus.set("Praxis could not open the provider’s website in your browser.");
    }
  }

  protected selectStep(index: number, heading: HTMLElement): void {
    this.step.set(index);
    afterNextRender({ write: () => heading.focus() }, { injector: this.injector });
  }

  protected async retryHost(status: HTMLElement): Promise<void> {
    if (this.host.retrying()) return;
    await this.host.retry();
    if (!this.host.canRetry()) status.focus();
  }

  protected async checkConnection(status: HTMLElement): Promise<void> {
    if (this.checkingConnection()) return;
    this.checkingConnection.set(true);
    await this.host.refresh();
    this.checkingConnection.set(false);
    status.focus();
  }

  private async loadProfile(): Promise<void> {
    if (this.profileBusy()) return;
    this.profileBusy.set(true);
    try {
      const result = await this.bridge.readSettings();
      if (result.status === "ok") {
        this.profile.set(result.data.manager.profile);
        this.profileStatus.set("");
      } else {
        this.profileStatus.set(result.error.message);
      }
    } catch {
      this.profileStatus.set("The Manager profile could not be read.");
    } finally {
      this.profileBusy.set(false);
    }
  }

  protected async saveProfile(event: SubmitEvent, value: string): Promise<void> {
    event.preventDefault();
    if (this.profileBusy()) return;
    const profile = value.trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile) || profile === "default") {
      this.profileStatus.set("Use a named profile with lowercase letters, digits, and single hyphens.");
      return;
    }
    this.profileBusy.set(true);
    try {
      const current = await this.bridge.readSettings();
      if (current.status === "error") {
        this.profileStatus.set(current.error.message);
        return;
      }
      const result = await this.bridge.saveSettings({ ...current.data, manager: { ...current.data.manager, profile } });
      if (result.status === "ok") {
        this.profile.set(result.data.manager.profile);
        this.profileStatus.set("Profile saved. Continue to verify the connection.");
        await this.host.refresh();
      } else {
        this.profileStatus.set(result.error.message);
      }
    } catch {
      this.profileStatus.set("The Manager profile could not be saved.");
    } finally {
      this.profileBusy.set(false);
    }
  }
}
